import { ConvexError, v } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type QueryCtx,
} from "../_generated/server";
import { requireIdentity } from "../requireIdentity";
import { requireTenantUser, type TenantUserResult } from "../requireTenantUser";
import { getCalvana, requireBookingAdmin, selectedProvider } from "../lib/bookingProvider";
import { currentSlot, hasPayment, hasPendingWork, hasHeldProgress } from "../lib/bookingSlots";
import { PERMISSIONS } from "../lib/permissions";
import { emitDomainEvent } from "../lib/domainEvents";
import { patchOpportunityLifecycle } from "../lib/opportunityActivity";
import { recordCloserReassignment } from "../lib/attribution/dealAttributions";
import { mappedHost } from "./bookings";
import { getEffectiveRange } from "../lib/unavailabilityValidation";
import { sha256Hex, randomToken } from "../lib/secretBox";
import { providerError, request, seal } from "./api";
import { approved, roster, routeIssue } from "./catalog";
import { createLock } from "./commands";
import { rosterWindow } from "./rosterHistory";
import { routeStillMatches } from "./routeHistory";
import { CalvanaError } from "./client";
import { parseCalvanaBooking } from "./events";
import { objectState, slotContact } from "./objects";
import { sameSlot } from "./sync";
import {
  buildCalvanaAvailability,
  buildCalvanaBookingChange,
  buildCalvanaCreateBooking,
  buildCalvanaRoute,
  parseCalvanaAvailability,
  parseCalvanaRoute,
} from "./schedulingContract";

const meetingId = v.optional(v.id("meetings"));
const guard = { version: v.number(), generation: v.number() };
const selection = { ...guard, rosterAt: v.optional(v.number()) };
const answers = v.array(
  v.object({ questionId: v.string(), value: v.union(v.string(), v.array(v.string()), v.boolean()) }),
);
const hostMemberId = v.optional(v.string());
const change = { meetingId: z.string(), revision: z.number().int() };
const command = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("create"),
    formId: z.string(),
    calendarId: z.string(),
    startAt: z.string(),
    timezone: z.string(),
    hostMemberId: z.string().optional(),
    answers: z
      .array(
        z.strictObject({
          questionId: z.string(),
          value: z.union([z.string(), z.array(z.string()), z.boolean()]),
        }),
      )
      .max(100),
  }),
  z.strictObject({ operation: z.literal("cancel"), ...change }),
  z.strictObject({ operation: z.literal("confirm"), ...change }),
  z.strictObject({ operation: z.literal("change_host"), ...change, hostMemberId: z.string() }),
  z.strictObject({
    operation: z.literal("reschedule"),
    ...change,
    startAt: z.string(),
    hostMemberId: z.string().optional(),
  }),
]);
type Command = z.infer<typeof command>;

function parse(value: string): Command {
  try {
    if (value.length <= 64_000) return command.parse(JSON.parse(value));
  } catch {
    /* never echo form responses */
  }
  throw new ConvexError("Check the booking details and try again.");
}

function changed(): never {
  throw new ConvexError("The booking or its settings changed. Refresh before trying again.");
}

async function access(ctx: QueryCtx, actor: TenantUserResult, id?: Id<"meetings">) {
  const { userId, tenantId, role } = actor;
  const tenant = await ctx.db.get("tenants", tenantId);
  const user = await ctx.db.get("users", userId);
  if (
    !user ||
    !user.isActive ||
    user.deletedAt ||
    user.invitationStatus === "pending" ||
    user.tenantId !== tenantId
  )
    return null;
  const conn = await getCalvana(ctx, tenantId);
  if (tenant?.status !== "active" || !conn?.verifiedAt || !conn.mappings || conn.error) return null;
  const { mappings, catalog } = conn;
  const people = await roster(ctx, tenantId);
  const staff = role !== "closer";
  const me = mappings.hosts.find((h) => h.userId === userId)?.memberId;
  const hosts = catalog.members
    .filter(
      (m) =>
        m.active &&
        m.takesCalls &&
        m.pickable &&
        (staff || m.id === me) &&
        mappings.hosts.some(
          (h) => h.memberId === m.id && people.closers.some((c) => c.id === h.userId && !c.pending),
        ),
    )
    .map((m) => ({ id: m.id, name: m.name }));
  let booking:
    | {
        id: string;
        calendarId: string;
        hostMemberId: string;
        startAt: number;
        confirmed: boolean;
        revision: number;
        canEdit: boolean;
        rosterPending?: true;
        transfer?: { fromUserId: Id<"users">; toUserId: Id<"users">; name: string; updatedAt: number };
      }
    | undefined;
  if (id) {
    const m = await ctx.db.get("meetings", id);
    if (
      !m ||
      m.tenantId !== tenantId ||
      !m.calvanaBookingId ||
      !m.calvanaCalendarId ||
      !m.calvanaHostId ||
      (!staff && (m.assignedCloserId !== userId || m.calvanaHostId !== me))
    )
      return null;
    const state = await objectState(ctx, tenantId, m.calvanaBookingId);
    const deal = await ctx.db.get("opportunities", m.opportunityId);
    if (
      state?.meetingId !== m._id ||
      !deal ||
      deal.tenantId !== tenantId ||
      (!staff && deal.assignedCloserId !== userId)
    )
      return null;
    booking = {
      id: m.calvanaBookingId,
      calendarId: m.calvanaCalendarId,
      ...(conn.rosterPending?.calendarIds.includes(m.calvanaCalendarId) && { rosterPending: true as const }),
      hostMemberId: m.calvanaHostId,
      ...(staff && !conn.rosterPending?.calendarIds.includes(m.calvanaCalendarId) &&
        deal.assignedCloserId && m.assignedCloserId && deal.assignedCloserId !== m.assignedCloserId
        ? {
            transfer: {
              fromUserId: deal.assignedCloserId,
              toUserId: m.assignedCloserId,
              name: catalog.members.find((h) => h.id === m.calvanaHostId)?.name ?? "the current host",
              updatedAt: deal.updatedAt,
            },
          }
        : {}),
      startAt: m.scheduledAt,
      confirmed: !!m.calvanaConfirmed,
      revision: state.applied,
      canEdit:
        m.status === "scheduled" &&
        deal.outcome !== "won" &&
        currentSlot(state) &&
        !(await hasPayment(ctx, deal._id)),
    };
  } else if (selectedProvider(tenant) !== "calvana" || tenant.newBookingsPaused || !approved(conn))
    return null;

  const forms = id
    ? []
    : mappings.forms.flatMap((route) => {
        if (route.purpose === "return" || routeIssue(catalog, mappings, people, route)) return [];
        const form = catalog.forms.find((f) => f.id === route.formId)!;
        const calendarIds = form.calendars;
        if (calendarIds.some((id) => conn.rosterPending?.calendarIds.includes(id))) return [];
        const requiredHost =
          role === "closer"
            ? me
            : route.purpose === "personal"
              ? catalog.calendars.find((c) => c.id === calendarIds[0])?.hosts[0]
              : undefined;
        if (
          (!staff && !me) ||
          (requiredHost &&
            !calendarIds.every((calId) =>
              catalog.calendars.some((c) => c.id === calId && c.hosts.includes(requiredHost)),
            ))
        )
          return [];
        return [
          {
            id: form.id,
            name: form.name,
            calendars: calendarIds,
            questions: form.questions,
            hostMemberId: requiredHost,
          },
        ];
      });
  if (!id && !forms.length) return null;
  const calendars = catalog.calendars
    .filter(
      (c) => c.active && (id ? c.id === booking?.calendarId : forms.some((f) => f.calendars.includes(c.id))),
    )
    .map((c) => ({
      id: c.id,
      name: c.name,
      hosts: c.hosts.filter((h) => hosts.some((member) => member.id === h)),
    }));
  return {
    userId,
    role,
    conn,
    view: {
      version: tenant.bookingProviderVersion ?? 0,
      generation: conn.generation,
      rosterAt: conn.rosterAt,
      timezone: conn.timezone,
      forms,
      calendars,
      hosts,
      booking,
    },
  };
}

export const options = query({
  args: { meetingId },
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [...PERMISSIONS["booking:create"]]);
    return (await access(ctx, actor, args.meetingId))?.view ?? null;
  },
});

type Authorized = NonNullable<Awaited<ReturnType<typeof access>>>;
function check(
  input: Authorized | null,
  args: { version: number; generation: number; rosterAt?: number; calendarId?: string; formId?: string; hostMemberId?: string },
  operation?: Command["operation"],
): asserts input is Authorized {
  if (!input || input.view.version !== args.version || input.conn.generation !== args.generation) changed();
  // Only a new host or slot choice depends on the displayed roster.
  const { booking, forms, calendars } = input.view;
  if (operation !== "cancel" && operation !== "confirm" &&
      (args.rosterAt !== input.conn.rosterAt || booking?.rosterPending)) changed();
  const ids = booking ? [booking.calendarId] : forms.find((f) => f.id === args.formId)?.calendars;
  if (!ids || (booking && !booking.canEdit) || (args.calendarId && !ids.includes(args.calendarId))) changed();
  const pin = booking
    ? input.role === "closer"
      ? booking.hostMemberId
      : undefined
    : forms.find((f) => f.id === args.formId)?.hostMemberId;
  if (
    (pin && pin !== args.hostMemberId) ||
    (args.hostMemberId &&
      !ids.some(
        (id) =>
          (!args.calendarId || args.calendarId === id) &&
          calendars.some((c) => c.id === id && c.hosts.includes(args.hostMemberId!)),
      ))
  )
    changed();
}

export const authorize = internalQuery({
  args: {
    ...selection,
    meetingId,
    calendarId: v.optional(v.string()),
    formId: v.optional(v.string()),
    hostMemberId,
  },
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [...PERMISSIONS["booking:create"]]);
    const result = await access(ctx, actor, args.meetingId);
    check(result, args);
    return result;
  },
});

export const route = action({
  args: { ...selection, formId: v.string(), answers, hostMemberId },
  handler: async (ctx, { answers, ...args }): Promise<ReturnType<typeof parseCalvanaRoute>> => {
    await requireIdentity(ctx);
    const scope = await ctx.runQuery(internal.calvana.scheduling.authorize, args);
    try {
      const { body, formId } = buildCalvanaRoute({
        formId: args.formId,
        answers,
        hostMemberId: args.hostMemberId,
      });
      const result = parseCalvanaRoute(
        await request(ctx, scope.conn, "/forms/" + formId + "/route", { method: "POST", body }),
      );
      await ctx.runQuery(internal.calvana.scheduling.authorize, {
        ...args,
        ...(result.result === "calendar" ? { calendarId: result.calendarId } : {}),
      });
      return result;
    } catch (error) {
      throw providerError(error);
    }
  },
});

export const availability = action({
  args: {
    ...selection,
    meetingId,
    formId: v.optional(v.string()),
    calendarId: v.string(),
    hostMemberId,
    startDate: v.string(),
    endDate: v.string(),
    timezone: v.string(),
  },
  handler: async (
    ctx,
    { startDate, endDate, timezone, ...args },
  ): Promise<ReturnType<typeof parseCalvanaAvailability>> => {
    await requireIdentity(ctx);
    const scope = await ctx.runQuery(internal.calvana.scheduling.authorize, args);
    try {
      const { calendarId, query } = buildCalvanaAvailability({
        calendarId: args.calendarId,
        hostMemberId: args.hostMemberId,
        startDate,
        endDate,
        timezone,
      });
      const result = parseCalvanaAvailability(
        await request(ctx, scope.conn, "/calendars/" + calendarId + "/availability", { query }),
      );
      if (result.calendarId !== calendarId || result.timezone !== timezone) changed();
      const fresh = await ctx.runQuery(internal.calvana.scheduling.authorize, args);
      if (fresh.view.booking?.revision !== scope.view.booking?.revision) changed();
      return result;
    } catch (error) {
      throw providerError(error);
    }
  },
});

function prepare(input: Command, scope: Authorized) {
  if (input.operation === "create") {
    const { operation, ...values } = input;
    const body = buildCalvanaCreateBooking({ ...values, urlParams: {} });
    const form = scope.view.forms.find((f) => f.id === input.formId);
    if (!form) changed();
    const emailQuestion = form.questions.find((q) => q.contact === "email");
    const email = input.answers.find((a) => a.questionId === emailQuestion?.id)?.value;
    if (
      !email ||
      typeof email !== "string" ||
      input.answers.some((a) => !form.questions.some((q) => q.id === a.questionId))
    ) {
      throw new ConvexError("Fill in the form's name, email and required answers.");
    }
    return {
      operation,
      path: "/bookings",
      body,
      calendarId: input.calendarId,
      hostId: input.hostMemberId,
      start: Date.parse(input.startAt),
      lock: createLock(input.calendarId, email),
    };
  }
  const booking = scope.view.booking;
  if (!booking || booking.revision !== input.revision || !booking.canEdit) changed();
  if (
    input.operation === "change_host" &&
    (scope.role === "closer" || input.hostMemberId === booking.hostMemberId)
  )
    changed();
  if (input.operation === "confirm" && booking.confirmed) changed();
  if (
    input.operation === "reschedule" &&
    Date.parse(input.startAt) === booking.startAt &&
    (!input.hostMemberId || input.hostMemberId === booking.hostMemberId)
  )
    changed();
  const bookingId = booking.id;
  const details =
    input.operation === "reschedule"
      ? {
          operation: input.operation,
          bookingId,
          startAt: input.startAt,
          hostMemberId: input.hostMemberId ?? booking.hostMemberId,
        }
      : input.operation === "change_host"
        ? { operation: input.operation, bookingId, hostMemberId: input.hostMemberId }
        : { operation: input.operation, bookingId };
  const change = buildCalvanaBookingChange(details);
  const hostId = "hostMemberId" in details ? details.hostMemberId : booking.hostMemberId;
  return {
    operation: input.operation,
    path: "/bookings/" + bookingId + "/" + change.operation,
    body: change.body,
    calendarId: booking.calendarId,
    hostId,
    start:
      input.operation === "reschedule"
        ? Date.parse(input.startAt)
        : input.operation === "change_host"
          ? booking.startAt
          : undefined,
    lock: bookingId,
  };
}

async function verifySlot(
  ctx: QueryCtx,
  scope: Authorized,
  start: number,
  end: number,
  hostId: string,
  exclude?: Id<"meetings">,
) {
  const { tenantId } = scope.conn;
  const userId = scope.conn.mappings?.hosts.find((h) => h.memberId === hostId)?.userId;
  if (!userId) changed();
  const day = Math.floor(start / 86_400_000) * 86_400_000;
  const away = await ctx.db
    .query("closerUnavailability")
    .withIndex("by_closerId_and_date", (q) => q.eq("closerId", userId).gte("date", day).lt("date", end))
    .take(50);
  if (
    away.some((a) => {
      const range = getEffectiveRange(a);
      return a.tenantId === tenantId && range.rangeStart < end && range.rangeEnd > start;
    })
  )
    throw new ConvexError("This closer is marked away. Choose another time.");
  const live = await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_status_and_scheduledAt", (q) =>
      q
        .eq("tenantId", tenantId)
        .eq("assignedCloserId", userId)
        .eq("status", "scheduled")
        .gte("scheduledAt", start - 86_400_000)
        .lt("scheduledAt", end),
    )
    .take(100);
  if (
    live.length === 100 ||
    live.some(
      (m) =>
        m._id !== exclude &&
        m.bookingProvider !== "calvana" &&
        m.scheduledAt + m.durationMinutes * 60_000 > start,
    )
  ) {
    throw new ConvexError(
      "An existing calendar invitation overlaps this time. Choose a different host or time.",
    );
  }
}

const submission = { ...selection, requestId: v.string(), input: v.string() };
const conflict = () =>
  new ConvexError("This booking is already being updated. Wait for the change to arrive.");
// For edits, first verify the invitation we are about to change. Calvana
// keeps the same ID after a move and has no conditional revision on POST.
// reserve repeats local authorization after the read to fence concurrent work.
export const preflight = internalQuery({
  args: submission,
  handler: async (ctx, args) => {
    const input = parse(args.input);
    if (input.operation === "create") changed();
    const actor = await requireTenantUser(ctx, [...PERMISSIONS["booking:create"]]);
    const existing = await ctx.db
      .query("bookingCommands")
      .withIndex("by_tenantId_and_requestId", (q) =>
        q.eq("tenantId", actor.tenantId).eq("requestId", args.requestId),
      )
      .unique();
    if (existing && (existing.state === "sent" || existing.state === "failed")) return null;
    const id = ctx.db.normalizeId("meetings", input.meetingId);
    if (!id) changed();
    const scope = await access(ctx, actor, id);
    if (!scope) changed();
    const { hostId, calendarId } = prepare(input, scope);
    check(scope, { ...args, hostMemberId: hostId, calendarId }, input.operation);
    const meeting = await ctx.db.get("meetings", id);
    if (!meeting?.calvanaBookingId || meeting.tenantId !== actor.tenantId) changed();
    return { meeting, conn: scope.conn };
  },
});

export const reserve = internalMutation({
  args: {
    ...submission, key: v.string(), protectedRequest: v.string(), fingerprint: v.string(),
    snapshot: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const input = parse(args.input);
    const id = input.operation === "create" ? undefined : ctx.db.normalizeId("meetings", input.meetingId);
    if (id === null) changed();
    const actor = await requireTenantUser(ctx, [...PERMISSIONS["booking:create"]]);
    const { tenantId, userId } = actor;
    const existing = await ctx.db
      .query("bookingCommands")
      .withIndex("by_tenantId_and_requestId", (q) =>
        q.eq("tenantId", tenantId).eq("requestId", args.requestId),
      )
      .unique();
    const now = Date.now();
    if (existing) {
      if (
        existing.userId !== userId ||
        existing.provider !== "calvana" ||
        existing.fingerprint !== args.fingerprint
      )
        changed();
      if (existing.state === "sent")
        return { recorded: true as const, bookingId: existing.providerBookingId };
      if (existing.state === "failed")
        throw new ConvexError("This request was refused. Check the details and try again.");
      if (existing.state === "sending" && now - existing.updatedAt < 30_000) throw conflict();
      if (now - existing.createdAt >= 24 * 3_600_000) {
        throw new ConvexError("The retry window has expired. Check Calvana before booking again.");
      }
    }
    const scope = await access(ctx, actor, id);
    if (!scope) changed();
    const prepared = prepare(input, scope);
    const { calendarId, hostId, start, operation } = prepared;
    check(scope, {
      ...args,
      hostMemberId: hostId,
      calendarId,
      formId: input.operation === "create" ? input.formId : undefined,
    }, operation);
    if (id) {
      // Compare the fresh provider references with the current meeting and
      // review markers in the reservation transaction, after the GET.
      const meeting = await ctx.db.get("meetings", id);
      if (!meeting || !args.snapshot) changed();
      const fresh = parseCalvanaBooking(JSON.parse(args.snapshot));
      if (!sameSlot(meeting, fresh, await slotContact(ctx, scope.conn, meeting, fresh)))
        return { drift: true as const };
    }
    if (
      existing &&
      existing.generation !== scope.conn.generation &&
      (!existing.keyId || existing.keyId !== scope.conn.keyId)
    ) {
      throw new ConvexError("The API key changed. Check Calvana before retrying this request.");
    }
    if (existing && input.operation === "create" && !(await routeStillMatches(
      ctx, scope.conn, { calendarId: input.calendarId, formId: input.formId, hostId },
      existing.createdAt, existing.version,
    ))) changed();
    if (existing && (operation === "reschedule" || operation === "change_host")) {
      // Retrying the same request must respect its original host list,
      // even if Calvana has since restored that list.
      const history = await rosterWindow(ctx, scope.conn, calendarId, existing.createdAt);
      if (!history || history.after || existing.calendarId !== calendarId || existing.hostId !== hostId) changed();
    }
    const lock = await sha256Hex(tenantId + ":" + prepared.lock);
    const earlier = await ctx.db
      .query("bookingCommands")
      .withIndex("by_tenantId_and_lock_and_createdAt", (q) => q.eq("tenantId", tenantId).eq("lock", lock))
      .order("desc")
      .take(10);
    if (
      earlier.some(
        (c) =>
          c._id !== existing?._id &&
          (c.state === "sending" ||
            c.state === "uncertain" ||
            (c.state === "sent" &&
              (input.operation === "create"
                ? now - c.createdAt < 60_000
                : c.expectedRevision === input.revision))),
      )
    )
      throw conflict();
    let end;
    if (start !== undefined) {
      const cal = scope.conn.catalog.calendars.find((c) => c.id === calendarId);
      if (!cal) changed();
      end = start + cal.duration * 60_000;
      // A pooled time does not identify the winning host. Never offer an
      // unpinned create if any candidate has a known conflict outside Calvana.
      const candidates = hostId ? [hostId] : cal.hosts;
      if (!candidates.length) changed();
      for (const host of candidates) await verifySlot(ctx, scope, start, end, host, id);
      const pending = await ctx.db
        .query("bookingCommands")
        .withIndex("by_tenantId_and_state", (q) => q.eq("tenantId", tenantId).eq("state", "sending"))
        .take(100);
      if (
        pending.length === 100 ||
        pending.some(
          (c) =>
            c._id !== existing?._id &&
            hostId &&
            c.hostId === hostId &&
            c.start !== undefined &&
            c.start < end! &&
            (c.end ?? 0) > start,
        )
      )
        throw conflict();
    }
    let commandId;
    const key = existing?.key ?? args.key;
    if (existing) {
      commandId = existing._id;
      await ctx.db.patch("bookingCommands", commandId, {
        state: "sending",
        updatedAt: now,
        error: undefined,
      });
    } else {
      commandId = await ctx.db.insert("bookingCommands", {
        tenantId,
        userId,
        provider: "calvana",
        requestId: args.requestId,
        key,
        lock,
        fingerprint: args.fingerprint,
        version: args.version,
        generation: args.generation,
        keyId: scope.conn.keyId,
        request: args.protectedRequest,
        operation,
        calendarId,
        formId: input.operation === "create" ? input.formId : undefined,
        providerBookingId: scope.view.booking?.id,
        meetingId: id,
        state: "sending",
        createdAt: now,
        updatedAt: now,
        expectedRevision: scope.view.booking?.revision,
        hostId,
        start,
        end,
      });
    }
    return {
      recorded: false as const,
      commandId,
      key,
      conn: scope.conn,
      prepared,
      bookingId: scope.view.booking?.id,
    };
  },
});

export const finish = internalMutation({
  args: {
    id: v.id("bookingCommands"),
    state: v.union(v.literal("sent"), v.literal("failed"), v.literal("uncertain")),
    error: v.optional(v.string()),
    bookingId: v.optional(v.string()),
    contactAttempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get("bookingCommands", args.id);
    if (!row || row.state === "sent" || row.resolvedAt) return;
    if (args.contactAttempt !== row.contactAttempt) return;
    await ctx.db.patch("bookingCommands", row._id, {
      state: args.state,
      error: args.error,
      providerBookingId: args.bookingId ?? row.providerBookingId,
      updatedAt: Date.now(),
      request: args.state === "uncertain" ? row.request : undefined,
    });
    if (args.state === "uncertain") return;
    const waiting = await ctx.db
      .query("calvanaReceipts")
      .withIndex("by_waitingFor", (q) => q.eq("waitingFor", row._id))
      .take(50);
    for (const receipt of waiting) {
      if (receipt.tenantId !== row.tenantId || receipt.state !== "held") continue;
      await ctx.db.patch("calvanaReceipts", receipt._id, {
        state: "pending",
        waitingFor: undefined,
        reason: undefined,
      });
      await ctx.scheduler.runAfter(0, internal.calvana.inbox.process, { id: receipt._id });
    }
  },
});

type SubmitResult = { status: "sent" | "uncertain"; bookingId?: string };

export const submit = action({
  args: submission,
  handler: async (ctx, args): Promise<SubmitResult> => {
    const input = parse(args.input);
    await requireIdentity(ctx);
    if (!/^[a-zA-Z0-9_-]{12,128}$/.test(args.requestId)) changed();
    const scope = await ctx.runQuery(internal.calvana.scheduling.session, {});
    const fingerprint = await sha256Hex(JSON.stringify(input));
    const key = randomToken();
    const protectedRequest = await seal(scope, "command:" + args.requestId, JSON.stringify(input));
    let reserved;
    try {
      const preflight = input.operation !== "create"
        ? await ctx.runQuery(internal.calvana.scheduling.preflight, args) : null;
      const at = Date.now();
      const snapshot = preflight
        ? JSON.stringify(await request(ctx, preflight.conn, "/bookings/" + preflight.meeting.calvanaBookingId))
        : undefined;
      reserved = await ctx.runMutation(internal.calvana.scheduling.reserve, {
        ...args, key, protectedRequest, fingerprint, snapshot,
      });
      if ("drift" in reserved) {
        if (preflight && snapshot && parseCalvanaBooking(JSON.parse(snapshot)).id === preflight.meeting.calvanaBookingId) {
          await ctx.runMutation(internal.calvana.sync.observe, {
            tenantId: preflight.conn.tenantId, generation: preflight.conn.generation, at, raw: snapshot,
          });
        }
        throw new ConvexError(
          "Calvana has a different appointment. Check the booking history before making a change.",
        );
      }
    } catch (error) {
      throw providerError(error);
    }
    if (reserved.recorded) return { status: "sent", bookingId: reserved.bookingId };

    const { prepared, commandId, conn } = reserved;
    let bookingId = reserved.bookingId;
    try {
      const response = await request(ctx, conn, prepared.path, {
        method: "POST",
        body: prepared.body,
        idempotencyKey: reserved.key,
      });
      const booking = parseCalvanaBooking(response);
      if (bookingId && booking.id !== bookingId) throw new Error("Unexpected Calvana response");
      bookingId = booking.id;
      const { hostId, calendarId, start } = prepared;
      if (
        booking.calendar?.id !== calendarId ||
        (start !== undefined && booking.startAt !== start) ||
        (hostId && booking.host?.id !== hostId) ||
        !conn.catalog.calendars.find((c) => c.id === calendarId)?.hosts.includes(booking.host?.id ?? "") ||
        (input.operation === "create" && booking.form?.id !== input.formId)
      ) {
        throw new Error("The returned calendar, slot or host needs review");
      }
      // The API response is an acknowledgement. Only a signed event or a
      // matching log event has a revision and may write a meeting.
      await ctx.runMutation(internal.calvana.scheduling.finish, { id: commandId, state: "sent", bookingId });
      return { status: "sent", bookingId };
    } catch (error) {
      const certain =
        error instanceof CalvanaError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429 &&
        error.code !== "idempotency_key_in_use";
      await ctx.runMutation(internal.calvana.scheduling.finish, {
        id: commandId,
        state: certain ? "failed" : "uncertain",
        bookingId,
        error: error instanceof CalvanaError ? error.code : "check_response",
      });
      if (error instanceof CalvanaError && error.code === "prospect_already_booked") {
        throw new ConvexError(
          "This person already has a call. Check their existing invitation before moving it.",
        );
      }
      if (error instanceof CalvanaError && error.code === "slot_unavailable") {
        throw new ConvexError(
          "This time is no longer available. Refresh the calendar and choose another time.",
        );
      }
      if (certain || (error instanceof CalvanaError && error.status === 429)) throw providerError(error);
      return { status: "uncertain", bookingId };
    }
  },
});

export const session = internalQuery({
  args: {},
  handler: async (ctx) => {
    const { tenantId } = await requireTenantUser(ctx, [...PERMISSIONS["booking:create"]]);
    const conn = await getCalvana(ctx, tenantId);
    if (!conn || (await ctx.db.get("tenants", tenantId))?.status !== "active") changed();
    return { tenantId, workspaceId: conn.workspaceId };
  },
});

// A timeout can mean that Calvana sent the invitation. Operators reconcile
// against the actual invitation before releasing this specific command. A
// manual decision never creates or cancels an invitation, or writes a slot.
export const resolve = mutation({
  args: {
    id: v.id("bookingCommands"),
    updatedAt: v.number(),
    receiptId: v.optional(v.id("calvanaReceipts")),
  },
  handler: async (ctx, { id, updatedAt, receiptId }): Promise<void> => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const row = await ctx.db.get("bookingCommands", id);
    const now = Date.now();
    if (
      tenant.status !== "active" ||
      !row ||
      row.tenantId !== tenant._id ||
      row.provider !== "calvana" ||
      row.updatedAt !== updatedAt ||
      (row.state !== "uncertain" && !(row.state === "sending" && now - row.updatedAt >= 5 * 60_000))
    )
      changed();
    const conn = await getCalvana(ctx, tenant._id);
    if (!conn) changed();
    const waiting = await ctx.db
      .query("calvanaReceipts")
      .withIndex("by_waitingFor", (q) => q.eq("waitingFor", id))
      .take(51);
    if (waiting.length > 50) changed();
    const receipt = waiting.find((r) => r._id === receiptId);
    if (
      receiptId &&
      (!receipt ||
        receipt.tenantId !== tenant._id ||
        receipt.workspaceId !== conn.workspaceId ||
        receipt.state !== "held" ||
        receipt.type !== "booking.created" ||
        row.operation !== "create")
    )
      changed();
    // A waiting receipt was already matched by actor, contact, host, calendar
    // and slot. Only the chosen signed receipt can be linked to this request.
    const accepted = !!receipt;
    await ctx.runMutation(internal.calvana.scheduling.finish, {
      id,
      state: accepted ? "sent" : "failed",
      contactAttempt: row.contactAttempt,
      bookingId: receipt?.subjectId,
      error: accepted ? undefined : "manually_reviewed",
    });
    await ctx.db.patch("bookingCommands", id, {
      resolvedAt: now,
      resolvedBy: userId,
      eventId: receipt?.eventId,
    });
  },
});

/** An external host change does not convey access to a deal. After the
 * invitations agree, an admin can move the owner in one audited write. */
export const completeHandoff = mutation({
  args: {
    ...guard,
    meetingId: v.id("meetings"),
    revision: v.number(),
    updatedAt: v.number(),
    fromUserId: v.id("users"),
    toUserId: v.id("users"),
  },
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [...PERMISSIONS["reassignment:execute"]]);
    const { tenantId, userId } = actor;
    const scope = await access(ctx, actor, args.meetingId);
    if (!scope || scope.view.version !== args.version || scope.view.generation !== args.generation) changed();
    const booking = scope.view.booking;
    if (
      !booking?.canEdit ||
      booking.revision !== args.revision ||
      booking.transfer?.fromUserId !== args.fromUserId ||
      booking.transfer.toUserId !== args.toUserId ||
      booking.transfer.updatedAt !== args.updatedAt
    )
      changed();
    const meeting = await ctx.db.get("meetings", args.meetingId);
    if (!meeting || meeting.tenantId !== tenantId) changed();
    const deal = await ctx.db.get("opportunities", meeting.opportunityId);
    if (
      !deal ||
      deal.tenantId !== tenantId ||
      deal.outcome !== "open" ||
      deal.assignedCloserId !== args.fromUserId ||
      deal.updatedAt !== args.updatedAt
    )
      changed();
    if ((await hasPendingWork(ctx, deal._id)) || (await hasHeldProgress(ctx, deal._id))) {
      throw new ConvexError("Review the existing results and tasks before transferring this deal.");
    }
    const slots = await ctx.db
      .query("meetings")
      .withIndex("by_opportunityId_and_status_and_scheduledAt", (q) =>
        q.eq("opportunityId", deal._id).eq("status", "scheduled"),
      )
      .take(51);
    if (slots.length > 50 || !slots.length) changed();
    for (const slot of slots) {
      if (scope.conn.rosterPending && (!slot.calvanaCalendarId ||
          scope.conn.rosterPending.calendarIds.includes(slot.calvanaCalendarId))) changed();
      if (
        slot.tenantId !== tenantId ||
        slot.assignedCloserId !== args.toUserId ||
        !slot.calvanaBookingId ||
        !slot.calvanaHostId
      ) {
        throw new ConvexError("All scheduled invitations must be with this host in Calvana first.");
      }
      const host = await mappedHost(ctx, scope.conn, slot.calvanaHostId);
      const cursor = await objectState(ctx, tenantId, slot.calvanaBookingId);
      if (
        host._id !== args.toUserId ||
        cursor?.meetingId !== slot._id ||
        !currentSlot(cursor) ||
        cursor.workspaceId !== scope.conn.workspaceId
      )
        changed();
      const lock = await sha256Hex(tenantId + ":" + slot.calvanaBookingId);
      const requests = await ctx.db
        .query("bookingCommands")
        .withIndex("by_tenantId_and_lock_and_createdAt", (q) => q.eq("tenantId", tenantId).eq("lock", lock))
        .order("desc")
        .take(10);
      if (
        requests.some(
          (r) =>
            r.state === "uncertain" ||
            r.state === "sending" ||
            (r.state === "sent" && r.expectedRevision === cursor.applied),
        )
      )
        throw conflict();
    }
    const at = Date.now();
    await patchOpportunityLifecycle(ctx, deal._id, { assignedCloserId: args.toUserId, updatedAt: at });
    await recordCloserReassignment(ctx, {
      tenantId,
      opportunityId: deal._id,
      meeting,
      fromUserId: args.fromUserId,
      toUserId: args.toUserId,
      at,
    });
    await emitDomainEvent(ctx, {
      tenantId,
      entityType: "opportunity",
      entityId: deal._id,
      eventType: "opportunity.reassigned",
      source: "admin",
      actorUserId: userId,
      occurredAt: at,
      metadata: {
        fromCloserId: args.fromUserId,
        toCloserId: args.toUserId,
        meetingId: meeting._id,
        source: "calvana",
      },
    });
  },
});
