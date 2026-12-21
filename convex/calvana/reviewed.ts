import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { hasPayment, hasPendingWork } from "../lib/bookingSlots";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { sha256Hex } from "../lib/secretBox";
import { findOpenSlackQualifiedOpportunity } from "../pipeline/slackJoinLookup";
import { request } from "./api";
import { parseCalvanaBooking, type CalvanaBooking } from "./events";
import { objectState } from "./inbox";
import { page } from "./sync";
import { assess, queued, type scope } from "./upcoming";

type Scope = Awaited<ReturnType<typeof scope>>;
type Lead = Doc<"leads">;
type Deal = Doc<"opportunities">;
type Candidate = NonNullable<Awaited<ReturnType<typeof assess>>>;
type Consent = { key: string; target: "new" | "qualified"; dealId?: Id<"opportunities"> };
type Decision = { issue: string } | { consent: Consent; candidate: Candidate };

const checkHistory = "Check the person’s deals, tasks and previous calls before importing.";
const checkIdentity = "Magnus couldn’t verify a unique Instagram match from before this booking.";
const checkSlack = "Verify the original Slack qualification and its setter before linking this deal.";
const checkSchedule = "Magnus couldn’t verify the full Calvana schedule. Check the booking again.";

// A different Calvana prospect can still have the same Instagram, phone or
// email. Read a bounded schedule, keeping only comparison keys inside Convex.
export async function otherAppointments(
  ctx: ActionCtx, conn: Scope["conn"], booking: CalvanaBooking,
): Promise<string[] | null> {
  const after = new Date().toISOString();
  const contacts = new Set<string>();
  let found = false;
  let cursor: string | undefined;
  for (let i = 0; i < 4; i++) {
    const result = page.parse(await request(ctx, conn, "/bookings", {
      query: { start_after: after, status: "scheduled", sort: "start_at", limit: 200, cursor },
    }));
    if (result.data.length > 200) return null;
    for (const item of result.data) {
      if (item && typeof item === "object" && "workspace_id" in item && item.workspace_id !== conn.workspaceId)
        return null;
      const b = parseCalvanaBooking(item);
      if (b.status !== "scheduled" || !b.prospect || b.truncated) return null;
      if (b.id === booking.id) {
        if (found || JSON.stringify(booking) !== JSON.stringify(b)) return null;
        found = true;
        continue;
      }
      contacts.add("prospect:" + b.prospect.id);
      const email = b.prospect.email && normalizeEmail(b.prospect.email);
      const phone = b.prospect.phone && normalizePhone(b.prospect.phone);
      if (email && !isPlaceholderEmail(email)) contacts.add("email:" + email);
      if (phone) contacts.add("phone:" + phone);
      const question = conn.mappings?.forms.find((f) => f.formId === b.form?.id)?.handleQuestion;
      for (const answer of b.answers ?? []) {
        if (!question || answer.id !== question) continue;
        const handle = normalizeInstagramHandle(answer.value);
        if (handle) contacts.add("instagram:" + handle);
      }
    }
    if (!result.has_more) return found ? [...contacts] : null;
    if (!result.next_cursor || cursor === result.next_cursor) return null;
    cursor = result.next_cursor;
  }
  return null;
}

async function qualification(ctx: QueryCtx, deal: Deal, handle: string, bookedAt: number, closerId?: Id<"users">) {
  const { tenantId, leadId } = deal;
  if (deal.source !== "slack_qualified" || deal.stage !== "qualified" || deal.outcome !== "open" ||
      deal.firstMeetingId || deal.firstBookedAt || deal.latestMeetingId || deal.nextMeetingId ||
      deal.firstBookingProgramId || deal.firstBookingProgramMappingStatus || deal.soldProgramId ||
      deal.paymentReceivedAt || deal.potentialDuplicateLeadId ||
      (deal.assignedCloserId && deal.assignedCloserId !== closerId)) return;
  const selected = await findOpenSlackQualifiedOpportunity(ctx, { tenantId, leadId, referenceTime: bookedAt });
  if (selected?._id !== deal._id || await hasPayment(ctx, deal._id) || await hasPendingWork(ctx, deal._id) ||
      await ctx.db.query("meetings").withIndex("by_opportunityId", (q) => q.eq("opportunityId", deal._id)).first()) return;
  const credit = await readLiveQueryRows(ctx.db.query("dealAttributions")
    .withIndex("by_tenantId_and_opportunityId_and_role", (q) =>
      q.eq("tenantId", tenantId).eq("opportunityId", deal._id)), 16);
  if (credit.capped || credit.rows.some((r) => r.meetingId || (r.role !== "lead_gen" && r.role !== "setter"))) return;
  const setters = credit.rows.filter((r) => r.role === "setter");
  const source = setters[0]?.source;
  if (setters.length !== 1 || source?.kind !== "slack_qualification") return;
  // Duplicate Slack submissions leave an audit event on the original
  // deal. Only the event named by the setter credit can authorize the join.
  const events = await readLiveQueryRows(ctx.db.query("slackQualificationEvents")
    .withIndex("by_tenantId_and_opportunityId", (q) => q.eq("tenantId", tenantId).eq("opportunityId", deal._id)), 32);
  const event = events.rows.find((r) => r._id === source.qualificationEventId);
  if (events.capped || !event || event.resultKind !== "created_opportunity" ||
      events.rows.some((r) => r.leadId !== leadId || r.platform !== "instagram" ||
        normalizeInstagramHandle(r.handleSnapshot) !== handle || (r !== event && r.resultKind !== "duplicate_pending")) ||
      event.submittedAt >= bookedAt || event._creationTime >= bookedAt || !deal.qualifiedBy ||
      event.slackUserId !== source.slackUserId || event.slackUserId !== deal.qualifiedBy.slackUserId ||
      event.slackTeamId !== deal.qualifiedBy.slackTeamId || event.submittedAt !== deal.qualifiedBy.submittedAt) return;
  return { event, credit: credit.rows };
}

async function slotBusy(ctx: QueryCtx, s: Scope, closerId: Id<"users">, start: number, end: number) {
  const { tenantId } = s.conn;
  const calls = await readLiveQueryRows(ctx.db.query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_status_and_scheduledAt", (q) =>
      q.eq("tenantId", tenantId).eq("assignedCloserId", closerId).eq("status", "scheduled")
        .gte("scheduledAt", start - 86_400_000).lt("scheduledAt", end)), 100);
  if (calls.capped || calls.rows.some((m) => m.scheduledAt + m.durationMinutes * 60_000 > start)) return true;
  for (const state of ["sending", "uncertain"] as const) {
    const commands = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_state", (q) => q.eq("tenantId", tenantId).eq("state", state)), 100);
    if (commands.capped || commands.rows.some((c) => {
      if (c.operation === "cancel" || (c.start !== undefined && c.start >= end) ||
          (c.end !== undefined && c.end <= start)) return false;
      const host = s.setup.hosts.find((h) => h.memberId === c.hostId);
      return !host || host.userId === closerId;
    })) return true;
  }
  return false;
}

// The webhook commits the observed revision before a worker applies it. A
// pending deletion or spam update cannot be treated as a clean prospect.
async function unsettled(ctx: QueryCtx, s: Scope, subjectId: string, row?: Doc<"calvanaObjects"> | null) {
  const { tenantId, workspaceId } = s.conn;
  if (row && (row.workspaceId !== workspaceId || row.applied !== row.observed ||
      row.deleted || row.spam || row.leadId || row.meetingId)) return true;
  for (const state of ["pending", "held"] as const) {
    if (await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_state_and_revision",
      (q) => q.eq("tenantId", tenantId).eq("subjectId", subjectId).eq("state", state).gte("revision", 0)).first())
      return true;
  }
  return false;
}

// Only run after the individual comparison has resolved one person and found
// no conflicting evidence. Run again with fresh provider data in the write.
export async function reviewCopy(
  ctx: QueryCtx, s: Scope, b: CalvanaBooking, lead: Lead, handle: string,
  capture: Doc<"leadGenSubmissions"> | undefined, others?: string[] | null,
): Promise<Decision> {
  const { tenantId } = s.conn;
  const leadId = lead._id;
  const bookedAt = b.bookedAt;
  if (!bookedAt || !b.prospect || lead.tenantId !== tenantId || lead.status !== "active" ||
      lead.mergedIntoLeadId || lead._creationTime >= bookedAt) return { issue: checkIdentity };
  const candidate = await assess(ctx, s, b, leadId);
  if (!candidate?.row.key) return { issue: candidate?.row.issue ?? checkHistory };
  const aliases = await readLiveQueryRows(ctx.db.query("leadIdentifiers")
    .withIndex("by_leadId", (q) => q.eq("leadId", leadId)), 32);
  const handles = aliases.rows.filter((r) => r.type === "instagram" && r.value === handle);
  const handleOwners = await ctx.db.query("leadIdentifiers").withIndex("by_tenantId_and_type_and_value", (q) =>
    q.eq("tenantId", tenantId).eq("type", "instagram").eq("value", handle)).take(2);
  if (aliases.capped || aliases.rows.some((r) => r.tenantId !== tenantId) || handles.length !== 1 ||
      handleOwners.length !== 1 || handleOwners[0]._id !== handles[0]._id || handles[0]._creationTime >= bookedAt ||
      !["slack_qualified", "lead_gen"].includes(handles[0].source)) return { issue: checkIdentity };
  const existing = await ctx.db.query("calvanaObjects")
    .withIndex("by_tenantId_and_leadId", (q) => q.eq("tenantId", tenantId).eq("leadId", leadId)).first();
  if (existing) return { issue: checkHistory };
  const prospect = await objectState(ctx, tenantId, b.prospect.id);
  const submission = b.submissionId ? await objectState(ctx, tenantId, b.submissionId) : null;
  if (await unsettled(ctx, s, b.prospect.id, prospect) ||
      (b.submissionId && (await unsettled(ctx, s, b.submissionId, submission) ||
        await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaSubmissionId", (q) =>
          q.eq("tenantId", tenantId).eq("calvanaSubmissionId", b.submissionId!)).first())))
    return { issue: "Check the prospect and form updates in the Inbox before importing." };

  const deals = await ctx.db.query("opportunities")
    .withIndex("by_tenantId_and_leadId", (q) => q.eq("tenantId", tenantId).eq("leadId", leadId)).take(2);
  if (deals.length > 1) return { issue: checkHistory };
  const deal = deals[0];
  const closerId = s.setup.hosts.find((h) => h.memberId === b.host?.id)?.userId;
  if (!closerId || !b.startAt || !b.endAt || await slotBusy(ctx, s, closerId, b.startAt, b.endAt))
    return { issue: "Another call or a pending calendar change may overlap this slot. Check the closer’s schedule." };
  const slack = deal && await qualification(ctx, deal, handle, bookedAt, closerId);
  if (deal && !slack) return { issue: checkSlack };
  if (!deal && (!capture || capture._creationTime >= bookedAt)) return { issue: checkIdentity };

  const keys = new Set(["prospect:" + b.prospect.id]);
  for (const entry of [b.prospect, lead]) {
    const email = entry.email && normalizeEmail(entry.email);
    if (email && !isPlaceholderEmail(email)) keys.add("email:" + email);
    const phone = entry.phone && normalizePhone(entry.phone);
    if (phone) keys.add("phone:" + phone);
  }
  for (const a of aliases.rows) keys.add(a.type + ":" + a.value);
  for (const key of keys) {
    if (key.startsWith("email:") && await queued(ctx, tenantId, key.slice(6)) ||
        key.startsWith("phone:") && await queued(ctx, tenantId, undefined, key.slice(6)))
      return { issue: "Resolve the pending booking for this person first." };
  }
  if (others === null) return { issue: checkSchedule };
  if (others?.some((key) => keys.has(key)))
    return { issue: "Another upcoming Calvana booking shares this person’s contact details. Compare both calls." };

  // Bind the complete approved identity and exact qualification, not just
  // the booking ID. The shared candidate key includes setup, actor and copies.
  const key = await sha256Hex(JSON.stringify([
    "reviewed-copy", candidate.row.key, lead, aliases.rows, handle, capture, deal, slack, prospect, submission,
  ]));
  return { candidate, consent: { key, target: deal ? "qualified" : "new", dealId: deal?._id } };
}
