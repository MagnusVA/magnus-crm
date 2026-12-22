import { ConvexError, v, type Infer } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { action, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "../_generated/server";
import { requireIdentity } from "../requireIdentity";
import { requireTenantUser } from "../requireTenantUser";
import { getCalvana } from "../lib/bookingProvider";
import { normalizeEmail, normalizePhone } from "../lib/normalization";
import { randomToken, sha256Hex } from "../lib/secretBox";
import { open, providerError, request, seal } from "./api";
import { CalvanaError } from "./client";
import { objectState, prospectHistory } from "./objects";

// The caller supplies a meeting, never a provider account or prospect. Check
// both sides of the booking association on each read and immediately before a
// change. A separate host of a sibling call gets no access to this deal.
const meetingId = v.id("meetings");
const identity = v.object({ email: v.string(), phone: v.string() });

/** A provider contact may have been reassigned or edited since it booked.
 * Never expose its notes through another person's meeting. */
export async function assertContactMatches(
  ctx: QueryCtx,
  tenantId: Id<"tenants">,
  leadId: Id<"leads">,
  details: { email?: string; phone?: string },
) {
  const conflict = () =>
    new ConvexError("This contact detail belongs to another person in Magnus. Review it first.");
  for (const type of ["email", "phone"] as const) {
    const value =
      type === "email" ? normalizeEmail(details.email ?? "") : normalizePhone(details.phone ?? "");
    if (!value) continue;
    const matches = await ctx.db
      .query("leadIdentifiers")
      .withIndex("by_tenantId_and_type_and_value", (q) =>
        q.eq("tenantId", tenantId).eq("type", type).eq("value", value),
      )
      .take(10);
    if (matches.length === 10 || matches.some((i) => i.leadId !== leadId)) throw conflict();
    if (type === "email") {
      const direct = await ctx.db
        .query("leads")
        .withIndex("by_tenantId_and_email", (q) => q.eq("tenantId", tenantId).eq("email", value))
        .take(10);
      if (direct.length === 10 || direct.some((l) => l._id !== leadId && l.status !== "merged"))
        throw conflict();
    }
  }
}

const unavailable = () => new ConvexError("Refresh the meeting and check the linked Calvana contact.");

async function authorize(ctx: QueryCtx, id: Id<"meetings">, editing: boolean) {
  const actor = await requireTenantUser(
    ctx,
    editing ? ["tenant_master", "tenant_admin"] : ["tenant_master", "tenant_admin", "closer"],
  );
  const { tenantId, userId, role } = actor;
  const m = await ctx.db.get("meetings", id);
  if (
    !m ||
    m.tenantId !== tenantId ||
    m.bookingProvider !== "calvana" ||
    !m.calvanaProspectId ||
    !m.calvanaBookingId
  )
    throw unavailable();
  const [deal, tenant, conn, booking] = await Promise.all([
    ctx.db.get("opportunities", m.opportunityId),
    ctx.db.get("tenants", tenantId),
    getCalvana(ctx, tenantId),
    objectState(ctx, tenantId, m.calvanaBookingId),
  ]);
  if (
    tenant?.status !== "active" ||
    !conn?.verifiedAt ||
    conn.error ||
    !deal ||
    deal.tenantId !== tenantId ||
    !booking ||
    booking.workspaceId !== conn.workspaceId ||
    booking.leadId !== deal.leadId ||
    booking.prospectId !== m.calvanaProspectId ||
    booking.deleted ||
    (role === "closer" &&
      (deal.assignedCloserId !== userId ||
        m.assignedCloserId !== userId ||
        booking.meetingId !== m._id ||
        !conn.mappings?.hosts.some((h) => h.userId === userId && h.memberId === m.calvanaHostId) ||
        !conn.catalog.members.some((h) => h.id === m.calvanaHostId && h.active && h.takesCalls)))
  )
    throw unavailable();
  const linked = await objectState(ctx, tenantId, m.calvanaProspectId);
  if (linked?.deleted || (linked && linked.workspaceId !== conn.workspaceId) ||
      (linked?.leadId && linked.leadId !== deal.leadId) ||
      (await prospectHistory(ctx, tenantId, m.calvanaProspectId, booking, m.calvanaSubmissionId)).restricted) throw unavailable();
  return { conn, userId, prospect: m.calvanaProspectId, leadId: deal.leadId, canEdit: role !== "closer" };
}

const accessArgs = v.object({
  meetingId, editing: v.boolean(), current: v.optional(identity),
  reservation: v.optional(v.object({ id: v.id("bookingCommands"), attempt: v.number() })),
});

export const access = internalQuery({
  args: accessArgs,
  handler: async (ctx, args) => {
    const scope = await authorize(ctx, args.meetingId, args.editing);
    if (args.reservation) {
      const command = await ctx.db.get("bookingCommands", args.reservation.id);
      if (!args.editing || !command || command.tenantId !== scope.conn.tenantId || command.userId !== scope.userId ||
          command.meetingId !== args.meetingId || command.lock !== "prospect:" + scope.prospect ||
          command.provider !== "calvana" || command.generation !== scope.conn.generation ||
          command.contactAttempt !== args.reservation.attempt || command.state !== "sending" || command.resolvedAt)
        throw unavailable();
    }
    if (args.current) await assertContactMatches(ctx, scope.conn.tenantId, scope.leadId, args.current);
    return scope;
  },
});

// The provider budget and a preceding request can both delay dispatch.
// Check the original association again before each request and disclosure.
async function recheck(
  ctx: ActionCtx,
  scope: Awaited<ReturnType<typeof authorize>>,
  args: Infer<typeof accessArgs>,
) {
  const current = await ctx.runQuery(internal.calvana.contacts.access, args);
  if (
    current.userId !== scope.userId ||
    current.conn.tenantId !== scope.conn.tenantId ||
    current.conn.workspaceId !== scope.conn.workspaceId ||
    current.conn.generation !== scope.conn.generation ||
    current.prospect !== scope.prospect ||
    current.leadId !== scope.leadId
  )
    throw unavailable();
  return current;
}

function beforeContactRead(
  ctx: ActionCtx,
  scope: Awaited<ReturnType<typeof authorize>>,
  args: Infer<typeof accessArgs>,
) {
  return async () => {
    await recheck(ctx, scope, args);
    return true;
  };
}

const contact = z.object({
  id: z.string(),
  first_name: z.string(),
  last_name: z.string(),
  email: z.string(),
  phone: z.string(),
  spam: z.boolean(),
  updated_at: z.string().min(1),
});
const notes = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        prospect_id: z.string(),
        content: z.string(),
        updated_at: z.string(),
        author: z.object({ name: z.string().optional() }).nullish(),
      }),
    )
    .max(25),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

type ContactView = {
  generation: number;
  updatedAt: string;
  canEdit: boolean;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  spam: boolean;
  notes: { id: string; content: string; author: string | null; at: string }[];
  next: string | null;
};

// Notes and contact details are fetched on demand. Webhook receipts retain
// only linkage, revision and deletion markers. No copy of the note body can
// outlive a provider deletion in our timeline or analytics.
export const read = action({
  args: { meetingId, cursor: v.optional(v.string()) },
  handler: async (ctx, { meetingId, cursor }): Promise<ContactView> => {
    await requireIdentity(ctx);
    const args = { meetingId, editing: false };
    const scope = await ctx.runQuery(internal.calvana.contacts.access, args);
    const { conn, prospect } = scope;
    const path = "/prospects/" + prospect;
    const label = "notes:" + prospect + ":" + meetingId + ":" + conn.generation;
    try {
      if (cursor && cursor.length > 30_000) throw unavailable();
      const page = cursor ? await open(conn, label, cursor) : undefined;
      const person = contact.parse(await request(ctx, conn, path, {
        beforeRead: beforeContactRead(ctx, scope, args),
      }));
      if (person.id !== prospect) throw unavailable();
      const verified = { ...args, current: { email: person.email, phone: person.phone } };
      const list = notes.parse(
        await request(ctx, conn, path + "/notes", {
          query: { limit: 25, cursor: page },
          beforeRead: beforeContactRead(ctx, scope, verified),
        }),
      );
      if (list.data.some((n) => n.prospect_id !== prospect) || (list.has_more && !list.next_cursor))
        throw unavailable();
      const current = await recheck(ctx, scope, verified);
      return {
        firstName: person.first_name,
        lastName: person.last_name,
        email: person.email,
        phone: person.phone,
        spam: person.spam,
        generation: conn.generation,
        canEdit: current.canEdit,
        updatedAt: person.updated_at,
        notes: list.data.map((n) => ({
          id: n.id,
          content: n.content,
          author: n.author?.name ?? null,
          at: n.updated_at,
        })),
        next: list.has_more && list.next_cursor ? await seal(conn, label, list.next_cursor) : null,
      };
    } catch (error) {
      throw providerError(error);
    }
  },
});

const change = v.union(
  v.object({ type: v.literal("note"), content: v.string() }),
  v.object({
    type: v.literal("contact"),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    email: v.optional(v.string()),
    phone: v.optional(v.string()),
  }),
);
const edits = { meetingId, change, requestId: v.string(), updatedAt: v.string(), generation: v.number() };

function fields(input: Infer<typeof change>) {
  if (input.type === "note") {
    const content = input.content.trim();
    if (!content || content.length > 3000) throw new ConvexError("Enter a note of up to 3,000 characters.");
    return { content };
  }
  const body: Record<string, string | null> = {};
  for (const [key, value] of [
    ["first_name", input.firstName],
    ["last_name", input.lastName],
  ] as const) {
    if (value === undefined) continue;
    if (value.trim().length > 50) throw new ConvexError("Use up to 50 characters per name.");
    body[key] = value.trim() || null;
  }
  if (input.email !== undefined) {
    const email = normalizeEmail(input.email);
    if (!email || email.length > 254 || !z.email().safeParse(email).success)
      throw new ConvexError("Check the email address.");
    body.email = email;
  }
  if (input.phone !== undefined) {
    const phone = input.phone.trim();
    if (phone && (!/^\+[1-9]\d{6,14}$/.test(phone) || !normalizePhone(phone))) {
      throw new ConvexError("Use a phone number with its country code.");
    }
    body.phone = phone || null;
  }
  if (!Object.keys(body).length) throw new ConvexError("Choose the information to change.");
  return body;
}

// A retry after a successful edit can see a newer contact timestamp. Return
// the original acknowledgement before reading that changed snapshot.
export const acknowledged = internalQuery({
  args: { meetingId, requestId: v.string(), fingerprint: v.string() },
  handler: async (ctx, args) => {
    const { conn, userId } = await authorize(ctx, args.meetingId, true);
    const prior = await ctx.db
      .query("bookingCommands")
      .withIndex("by_tenantId_and_requestId", (q) =>
        q.eq("tenantId", conn.tenantId).eq("requestId", args.requestId),
      )
      .unique();
    if (!prior) return false;
    if (
      prior.userId !== userId ||
      prior.meetingId !== args.meetingId ||
      prior.fingerprint !== args.fingerprint ||
      prior.provider !== "calvana"
    )
      throw unavailable();
    return prior.state === "sent";
  },
});

// This code is local to the dispatch guard. It means no attempt on the
// command reached Calvana, so a new edit or an identical retry is safe.
const interrupted = "access_check_interrupted";

export const reserve = internalMutation({
  args: { ...edits, prospect: v.string(), current: identity, key: v.string(), fingerprint: v.string() },
  handler: async (ctx, args) => {
    const { conn, userId, prospect, leadId } = await authorize(ctx, args.meetingId, true);
    const { tenantId, generation, keyId } = conn;
    if (generation !== args.generation || prospect !== args.prospect) throw unavailable();
    const now = Date.now();
    const previous = await ctx.db
      .query("bookingCommands")
      .withIndex("by_tenantId_and_requestId", (q) =>
        q.eq("tenantId", tenantId).eq("requestId", args.requestId),
      )
      .unique();
    if (previous) {
      if (
        previous.userId !== userId ||
        previous.fingerprint !== args.fingerprint ||
        previous.meetingId !== args.meetingId ||
        previous.generation !== generation
      )
        throw unavailable();
      if (previous.state === "sent") return { sent: true as const };
      if (
        (previous.state === "failed" && previous.error !== interrupted) ||
        now - previous.createdAt >= 24 * 3600_000 ||
        (previous.state === "sending" && now - previous.updatedAt < 30_000)
      )
        throw unavailable();
    }
    const body = fields(args.change);
    await assertContactMatches(ctx, tenantId, leadId, args.current);
    if (args.change.type === "contact") await assertContactMatches(ctx, tenantId, leadId, args.change);
    const lock = "prospect:" + prospect;
    const latest = await ctx.db
      .query("bookingCommands")
      .withIndex("by_tenantId_and_lock_and_createdAt", (q) => q.eq("tenantId", tenantId).eq("lock", lock))
      .order("desc")
      .first();
    if (
      latest &&
      latest._id !== previous?._id &&
      (latest.state === "sending" ||
        latest.state === "uncertain" ||
        (previous && latest.createdAt >= previous.createdAt))
    )
      throw unavailable();
    // An expired attempt can still complete after a retry reuses its key.
    // Commands saved before attempts were recorded have already run once.
    const attempt = previous ? (previous.contactAttempt ?? 1) + 1 : 1;
    const key = previous?.key ?? args.key;
    const id =
      previous?._id ??
      (await ctx.db.insert("bookingCommands", {
        tenantId,
        userId,
        provider: "calvana",
        requestId: args.requestId,
        key,
        generation,
        keyId,
        lock,
        operation: args.change.type,
        version: 0,
        contactAttempt: attempt,
        meetingId: args.meetingId,
        fingerprint: args.fingerprint,
        createdAt: now,
        updatedAt: now,
        state: "sending",
      }));
    if (previous)
      await ctx.db.patch("bookingCommands", id, { state: "sending", contactAttempt: attempt, updatedAt: now, error: undefined });
    const priorDispatch = !!previous && previous.state !== "failed";
    return { sent: false as const, id, key, body, attempt, priorDispatch };
  },
});

export const write = action({
  args: edits,
  handler: async (ctx, args): Promise<{ status: "sent" | "uncertain" }> => {
    await requireIdentity(ctx);
    if (!/^[a-zA-Z0-9_-]{12,128}$/.test(args.requestId)) throw unavailable();
    fields(args.change);
    const edit = { meetingId: args.meetingId, editing: true };
    const scope = await ctx.runQuery(internal.calvana.contacts.access, edit);
    const { conn, prospect } = scope;
    if (args.generation !== conn.generation) throw unavailable();
    const note = args.change.type === "note";
    const path = "/prospects/" + prospect;
    const fingerprint = await sha256Hex(
      JSON.stringify([args.meetingId, prospect, args.change, args.updatedAt]),
    );
    if (
      await ctx.runQuery(internal.calvana.contacts.acknowledged, {
        meetingId: args.meetingId,
        requestId: args.requestId,
        fingerprint,
      })
    )
      return { status: "sent" };
    try {
      const before = contact.parse(await request(ctx, conn, path, {
        beforeRead: beforeContactRead(ctx, scope, edit),
      }));
      if (before.id !== prospect || before.updated_at !== args.updatedAt) throw unavailable();
      const reservation = await ctx.runMutation(internal.calvana.contacts.reserve, {
        ...args,
        prospect,
        fingerprint,
        key: randomToken(),
        current: { email: before.email, phone: before.phone },
      });
      if (reservation.sent) return { status: "sent" };
      const { id, key, body, attempt } = reservation;
      let stopped: "access_changed" | typeof interrupted | undefined;
      try {
        const response = await request(ctx, conn, note ? path + "/notes" : path, {
          method: note ? "POST" : "PATCH",
          body,
          idempotencyKey: key,
          beforeWrite: async () => {
            try {
              await recheck(ctx, scope, { ...edit, reservation: { id, attempt } });
            } catch (error) {
              stopped = error instanceof ConvexError ? "access_changed" : interrupted;
              throw error;
            }
          },
        });
        const match = note
          ? z.object({ prospect_id: z.string() }).parse(response).prospect_id
          : contact.parse(response).id;
        if (match !== prospect) throw unavailable();
        await ctx.runMutation(internal.calvana.scheduling.finish, { id, state: "sent", contactAttempt: attempt });
        return { status: "sent" };
      } catch (error) {
        const certain =
          error instanceof CalvanaError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429 &&
          error.code !== "idempotency_key_in_use";
        // Never release the lock if a previous attempt may have reached Calvana.
        const unsent = stopped && !reservation.priorDispatch;
        await ctx.runMutation(internal.calvana.scheduling.finish, {
          id, contactAttempt: attempt,
          state: certain || unsent ? "failed" : "uncertain",
          error: stopped ?? (error instanceof CalvanaError ? error.code : "check_response"),
        });
        if (unsent && stopped === interrupted) throw new ConvexError("This attempt stopped before sending. Try again with the same request.");
        if (certain || stopped === "access_changed") throw error;
        return { status: "uncertain" };
      }
    } catch (error) {
      throw providerError(error);
    }
  },
});
