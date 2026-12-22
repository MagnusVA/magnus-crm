import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type QueryCtx,
} from "../_generated/server";
import { getCalvana, requireBookingAdmin, selectedProvider } from "../lib/bookingProvider";
import { LIVE_QUERY_BYTE_BUDGET } from "../lib/liveQueryBounds";
import { requireIdentity } from "../requireIdentity";
import { providerError, request } from "./api";
import { CalvanaError } from "./client";
import { contactRestricted, objectState } from "./objects";
import { formLinks } from "./links";

const item = { id: v.id("calvanaObjects") };
const PAGE_SIZE = 50;
const unavailable = () => new ConvexError("This unfinished form is no longer available.");
type Attempt = Doc<"calvanaObjects">;

async function access(ctx: QueryCtx, tenant: Doc<"tenants">) {
  if (tenant.status !== "active" || selectedProvider(tenant) !== "calvana" || tenant.newBookingsPaused)
    return null;
  const conn = await getCalvana(ctx, tenant._id);
  if (!conn?.mappings) return null;
  const forms = (await formLinks(ctx, tenant._id)).filter((f) => f.purpose !== "return");
  return { conn, forms, version: tenant.bookingProviderVersion ?? 0 };
}

function attemptsByRecoveryTime(ctx: QueryCtx, tenantId: Id<"tenants">) {
  return ctx.db
    .query("calvanaObjects")
    .withIndex("by_tenantId_and_recoveryAt", (q) => q.eq("tenantId", tenantId).gt("recoveryAt", 0))
    .order("desc");
}

async function eligible(ctx: QueryCtx, row: Attempt, scope: NonNullable<Awaited<ReturnType<typeof access>>>) {
  const { conn, forms } = scope;
  if (
    !row.recoveryAt ||
    row.tenantId !== conn.tenantId ||
    row.workspaceId !== conn.workspaceId ||
    row.deleted ||
    row.progress !== "partial" ||
    row.bookingId ||
    row.observed !== row.applied ||
    !row.prospectId ||
    !row.subjectId.startsWith("sub_")
  )
    return null;
  const form = forms.find((f) => f.formId === row.formId);
  if (!form) return null;
  const prospect = await objectState(ctx, row.tenantId, row.prospectId);
  if (prospect?.spam || (prospect && prospect.workspaceId !== conn.workspaceId) ||
      await contactRestricted(ctx, row.tenantId, row, prospect)) return null;
  const started = row.submittedAt ?? row.recoveryAt;
  const later = await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
      q.eq("tenantId", row.tenantId).eq("calvanaProspectId", row.prospectId).gte("createdAt", started),
    )
    .first();
  if (later) return null;
  return {
    id: row._id,
    form: form.name,
    at: row.recoveryAt,
    calendar: conn.catalog.calendars.find((c) => c.id === row.routedCalendarId)?.name ?? null,
  };
}

// This subscription never returns personal details or the prospect's private resume link.
export const list = query({
  args: {},
  handler: async (ctx) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const scope = await access(ctx, tenant);
    if (!scope) return [];
    const candidates = await attemptsByRecoveryTime(ctx, scope.conn.tenantId).take(PAGE_SIZE);
    const rows = await Promise.all(candidates.map((row) => eligible(ctx, row, scope)));
    return rows.filter((row) => row !== null);
  },
});

export const page = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const scope = await access(ctx, tenant);
    if (!scope?.forms.length) return { page: [], isDone: true, continueCursor: "" };
    const result = await attemptsByRecoveryTime(ctx, scope.conn.tenantId).paginate({
      ...paginationOpts,
      numItems: Math.min(paginationOpts.numItems, PAGE_SIZE),
      maximumRowsRead: PAGE_SIZE * 2,
      maximumBytesRead: LIVE_QUERY_BYTE_BUDGET,
    });
    // Keep the candidate cursor even when every row on this page is ineligible.
    const rows = await Promise.all(result.page.map((row) => eligible(ctx, row, scope)));
    return { ...result, page: rows.filter((row) => row !== null) };
  },
});

export const current = internalQuery({
  args: item,
  handler: async (ctx, { id }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const scope = await access(ctx, tenant);
    const row = await ctx.db.get("calvanaObjects", id);
    if (!scope || !row?.prospectId || !(await eligible(ctx, row, scope))) throw unavailable();
    return { conn: scope.conn, version: scope.version, row, prospect: row.prospectId };
  },
});

export const dismiss = mutation({
  args: item,
  handler: async (ctx, { id }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const row = await ctx.db.get("calvanaObjects", id);
    if (tenant.status !== "active" || !row?.recoveryAt || row.tenantId !== tenant._id ||
        await contactRestricted(ctx, tenant._id, row, row.prospectId)) throw unavailable();
    await ctx.db.patch("calvanaObjects", id, { recoveryAt: undefined });
  },
});

export const close = internalMutation({
  args: { ...item, revision: v.number(), generation: v.number(), version: v.number() },
  handler: async (ctx, { id, revision, generation, version }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const scope = await access(ctx, tenant);
    const row = await ctx.db.get("calvanaObjects", id);
    if (
      scope &&
      scope.conn.generation === generation &&
      scope.version === version &&
      row?.tenantId === scope.conn.tenantId &&
      row.applied === revision &&
      row.observed === revision &&
      row.recoveryAt &&
      !await contactRestricted(ctx, tenant._id, row, row.prospectId)
    ) {
      await ctx.db.patch("calvanaObjects", id, { recoveryAt: undefined });
    }
  },
});

const submission = z.object({
  id: z.string(),
  form: z.object({ id: z.string() }),
  status: z.string(),
  updated_at: z.string(),
  booking_id: z.string().nullish(),
  qualified: z.boolean().nullish(),
  prospect: z.object({ id: z.string() }),
  resume_url: z.string().nullish(),
});
const person = z.object({
  id: z.string(),
  spam: z.boolean(),
  form_progress: z.string().nullish(),
  first_name: z.string(),
  last_name: z.string(),
  email: z.string(),
  phone: z.string(),
});
const bookings = z.object({
  data: z.array(z.object({ booked_at: z.string(), prospect: z.object({ id: z.string() }) })),
  has_more: z.boolean(),
});

function privateLink(value: string | null | undefined) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.origin === "https://calvana.com" && !url.username && !url.password ? value : null;
}

type Review = { name: string; email: string; phone: string; resumeUrl: string | null };

export const review = action({
  args: item,
  handler: async (ctx, { id }): Promise<Review | null> => {
    await requireIdentity(ctx);
    const { conn, row, prospect, version } = await ctx.runQuery(internal.calvana.recovery.current, { id });
    const close = async () => {
      await ctx.runMutation(internal.calvana.recovery.close, {
        id,
        revision: row.applied,
        generation: conn.generation,
        version,
      });
      return null;
    };
    try {
      const sub = submission.parse(await request(ctx, conn, "/submissions/" + row.subjectId));
      if (sub.id !== row.subjectId || sub.form.id !== row.formId || sub.prospect.id !== prospect)
        throw unavailable();
      if (
        sub.status !== "partial" ||
        sub.booking_id ||
        sub.qualified === false ||
        !(Date.parse(sub.updated_at) <= row.recoveryAt!)
      )
        return await close();
      const contact = person.parse(await request(ctx, conn, "/prospects/" + prospect));
      if (contact.id !== prospect) throw unavailable();
      if (contact.spam || contact.form_progress === "booked" || contact.form_progress === "disqualified")
        return await close();

      // A different form can have been started earlier but booked later. Check
      // booked_at across calendars. Incomplete history cannot establish eligibility.
      const history = bookings.parse(
        await request(ctx, conn, "/bookings", { query: { prospect_id: prospect, limit: 200 } }),
      );
      if (history.data.some((b) => b.prospect.id !== prospect || !Number.isFinite(Date.parse(b.booked_at))))
        throw unavailable();
      if (history.data.some((b) => Date.parse(b.booked_at) >= (row.submittedAt ?? row.recoveryAt!)))
        return await close();
      if (history.has_more) throw new ConvexError("Check this prospect's booking history in Calvana.");
      const fresh = await ctx.runQuery(internal.calvana.recovery.current, { id });
      if (
        fresh.row.applied !== row.applied ||
        fresh.conn.generation !== conn.generation ||
        fresh.version !== version
      )
        throw unavailable();
      return {
        name: [contact.first_name, contact.last_name].filter(Boolean).join(" "),
        email: contact.email,
        phone: contact.phone,
        resumeUrl: privateLink(sub.resume_url),
      };
    } catch (error) {
      if (error instanceof CalvanaError && error.code === "resource_not_found") return await close();
      throw providerError(error);
    }
  },
});
