import { ConvexError, v } from "convex/values";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalQuery, query, type QueryCtx } from "../_generated/server";
import { inspectBookingIdentity, isPlaceholderPollutedLead } from "../leads/identityResolution";
import { issuedWhileSelected, requireBookingAdmin } from "../lib/bookingProvider";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { WAITING_FOR_EARLIER_BOOKING } from "../pipeline/holdOrder";
import { requireIdentity } from "../requireIdentity";
import { providerError, request } from "./api";
import { bookingInputs, CHANGED_ROUTE, LATE_BOOKING, OUTSIDE_BOOKING_WINDOW } from "./bookings";
import { CalvanaError } from "./client";
import { parseCalvanaBooking, type CalvanaBooking } from "./events";
import { objectState } from "./inbox";
import { originalImport } from "./inboxQueue";
import { sameSlot } from "./sync";
import { activeSetup, connection, rejectedBooking, scope, workerIssue } from "./upcoming";

type Scope = Awaited<ReturnType<typeof scope>>;
type Lead = Doc<"leads">;
const changed = () => new ConvexError("The booking or setup changed. Check the booking again.");
const incomplete = "Some records could not be checked. Review this booking before making changes.";
const direct = "Direct · unassigned";

async function meetingFor(ctx: QueryCtx, tenantId: Id<"tenants">, bookingId: string, id?: Id<"meetings">) {
  const meeting = id && await ctx.db.get("meetings", id);
  if (meeting?.tenantId === tenantId && meeting.bookingProvider === "calvana" &&
      meeting.calvanaBookingId === bookingId) return meeting;
}

// A shortcut to an actual live creation. A setup test, replayed snapshot or
// reviewed import cannot demonstrate that a new booking reached the CRM.
export const latest = query({
  args: {},
  handler: async (ctx) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const active = await activeSetup(ctx, tenant);
    if (!active) return null;
    const { conn } = active;
    const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_type_and_receivedAt", (q) =>
        q.eq("tenantId", tenant._id).eq("state", "applied").eq("type", "booking.created")
          .gte("receivedAt", conn.connectedAt))
      .order("desc"), 64);
    for (const row of rows) {
      if (row.baseline || row.workspaceId !== conn.workspaceId ||
          row.reviewedBy || row.reviewedAt !== undefined || !row.meetingId) continue;
      const obj = await objectState(ctx, tenant._id, row.subjectId);
      if (obj?.workspaceId !== conn.workspaceId || !obj.meetingId) continue;
      // The creation keeps its original meeting even when a move replaces it.
      const call = await meetingFor(ctx, tenant._id, row.subjectId, row.meetingId);
      if (!call || call.createdAt < conn.connectedAt) continue;
      const current = obj.meetingId === row.meetingId ? call :
        await meetingFor(ctx, tenant._id, row.subjectId, obj.meetingId);
      if (current?.opportunityId === call.opportunityId &&
          await issuedWhileSelected(ctx, tenant, "calvana", call.createdAt)) {
        return { id: row.subjectId, receivedAt: row.receivedAt };
      }
    }
    return capped ? { incomplete: true as const } : null;
  },
});

async function closerName(ctx: QueryCtx, tenantId: Id<"tenants">, id?: Id<"users">) {
  const user = id && await ctx.db.get("users", id);
  return user?.tenantId === tenantId ? user.fullName || user.email : undefined;
}

// A prospect's firstCapturedAt survives a correction. Only a submission that
// still counts, from before the appointment was made, corroborates the handle.
async function captureFor(ctx: QueryCtx, lead: Lead, handle: string, bookedAt: number) {
  const { tenantId } = lead;
  const captures = await ctx.db.query("leadGenProspects")
    .withIndex("by_tenantId_and_dedupeKey", (q) => q.eq("tenantId", tenantId).eq("dedupeKey", "instagram:" + handle))
    .take(2);
  const prospect = captures[0];
  if (!prospect) return {};
  if (captures.length !== 1 || prospect.leadId !== lead._id || prospect.normalizedHandle !== handle)
    return { conflict: true };
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("leadGenSubmissions")
    .withIndex("by_tenantId_and_prospectId_and_submittedAt", (q) =>
      q.eq("tenantId", tenantId).eq("prospectId", prospect._id).lt("submittedAt", bookedAt)), 32);
  return { submission: rows.find((r) => r.voidedAt === undefined), capped };
}

async function personHistory(ctx: QueryCtx, lead: Lead, b: CalvanaBooking, warnings: Set<string>) {
  const { tenantId } = lead;
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("opportunities")
    .withIndex("by_tenantId_and_leadId_and_createdAt", (q) =>
      q.eq("tenantId", tenantId).eq("leadId", lead._id)).order("desc"), 8);
  if (capped) warnings.add(incomplete);
  const deals = [];
  for (const deal of rows) {
    const history = await readLiveQueryRows(ctx.db.query("meetings")
      .withIndex("by_opportunityId_and_scheduledAt", (q) =>
        q.eq("opportunityId", deal._id)).order("desc"), 8);
    if (history.capped || history.rows.some((call) => call.tenantId !== tenantId)) warnings.add(incomplete);
    const calls = history.rows.filter((call) => call.tenantId === tenantId).map((call) => ({
      id: call._id, at: call.scheduledAt, status: call.status, provider: call.bookingProvider ?? "calendly",
      sameTime: call.scheduledAt === b.startAt, linked: call.calvanaBookingId === b.id,
    }));
    if (calls.some((call) => call.sameTime && !call.linked))
      warnings.add("This person has another call at the same time. Check both invitations.");
    deals.push({
      id: deal._id, source: deal.source, stage: deal.stage, outcome: deal.outcome, createdAt: deal.createdAt,
      closer: await closerName(ctx, tenantId, deal.assignedCloserId), calls,
    });
  }
  return deals;
}

async function corroboration(ctx: QueryCtx, lead: Lead, b: CalvanaBooking, handle: string | undefined,
  warnings: Set<string>) {
  const evidence: string[] = [];
  const { tenantId } = lead;
  if (await isPlaceholderPollutedLead(ctx, lead._id)) warnings.add("Verify the identifiers on this person in Magnus.");
  const email = b.prospect?.email && normalizeEmail(b.prospect.email);
  const phone = b.prospect?.phone && normalizePhone(b.prospect.phone);
  if (email && !isPlaceholderEmail(email) && lead.email) {
    if (normalizeEmail(lead.email) === email) evidence.push("Same email on the CRM person");
    else warnings.add("The email differs from the one on the CRM person.");
  }
  if (phone && lead.phone) {
    if (normalizePhone(lead.phone) === phone) evidence.push("Same phone on the CRM person");
    else warnings.add("The phone differs from the one on the CRM person.");
  }
  if (handle && b.bookedAt) {
    const capture = await captureFor(ctx, lead, handle, b.bookedAt);
    if (capture.conflict) warnings.add("The Instagram capture does not identify the same person.");
    if (capture.capped) warnings.add(incomplete);
    if (capture.submission) evidence.push("Instagram captured by Lead Gen before booking");
    const qualifications = await readLiveQueryRows(ctx.db.query("slackQualificationEvents")
      .withIndex("by_tenantId_and_leadId_and_submittedAt", (q) =>
        q.eq("tenantId", tenantId).eq("leadId", lead._id).lt("submittedAt", b.bookedAt!)), 32);
    if (qualifications.capped) warnings.add(incomplete);
    if (qualifications.rows.some((event) => event.platform === "instagram" &&
        normalizeInstagramHandle(event.handleSnapshot) === handle)) {
      evidence.push("Same Instagram in a Slack qualification before booking");
    }
    const identifiers = await ctx.db.query("leadIdentifiers")
      .withIndex("by_tenantId_and_type_and_value", (q) =>
        q.eq("tenantId", tenantId).eq("type", "instagram").eq("value", handle)).take(2);
    if (identifiers.length === 1 && identifiers[0].leadId === lead._id) {
      const identifier = identifiers[0];
      // A booking can insert its own identifier with a backdated createdAt.
      // That is never independent evidence of a pre-existing relationship.
      if (identifier.source !== "calvana_booking") {
        evidence.push("Instagram source · " + identifier.source.replaceAll("_", " "));
      }
      if (identifier._creationTime > b.bookedAt) {
        warnings.add("Magnus recorded the handle after this call was booked.");
      }
    }
  }
  return evidence;
}

async function identify(ctx: QueryCtx, s: Scope, b: CalvanaBooking, warnings: Set<string>) {
  const route = s.setup.forms.find((f) => f.formId === b.form?.id);
  try {
    const { identity, submission } = await bookingInputs(ctx, s.conn, b, route);
    if (submission && submission.workspaceId !== s.conn.workspaceId) throw changed();
    const instagram = identity.socialHandle && normalizeInstagramHandle(identity.socialHandle.rawValue);
    const { match, conflicts, withholdPhone, potentialDuplicateLeadId } = await inspectBookingIdentity(ctx, identity);
    if (conflicts?.length || withholdPhone || potentialDuplicateLeadId) {
      warnings.add(conflicts?.length ? "The identifiers point to different people." :
        withholdPhone ? "A prior review reserved this phone for another person." :
        "A similar person already exists. Check their name and email before linking.");
      return { instagram };
    }
    if (submission && !submission.deleted && submission.leadId && submission.leadId !== match?.lead._id)
      warnings.add("The form is linked to another CRM record.");
    if (match?.via === "social_handle" && !instagram) {
      warnings.add("Check the Instagram answer in Calvana.");
      return {};
    }
    return { instagram, match };
  } catch (error) {
    const reason = rejectedBooking(error);
    if (!reason) throw error;
    warnings.add(reason);
    return {};
  }
}

async function callEvidence(ctx: QueryCtx, meeting: Doc<"meetings">, warnings: Set<string>) {
  const { tenantId } = meeting;
  const credit = await readLiveQueryRows(ctx.db.query("dealAttributions")
    .withIndex("by_tenantId_and_meetingId", (q) => q.eq("tenantId", tenantId).eq("meetingId", meeting._id)), 32);
  const complete = !credit.capped && credit.rows.every((row) => row.opportunityId === meeting.opportunityId);
  if (!complete) warnings.add(incomplete);
  const hasDM = credit.rows.some((row) => row.role === "dm_team" || row.role === "dm_closer");
  return {
    id: meeting._id, at: meeting.scheduledAt, status: meeting.status,
    closer: await closerName(ctx, tenantId, meeting.assignedCloserId),
    program: meeting.bookingProgramMappingStatus === "direct" ? direct : meeting.bookingProgramName,
    acquisition: !complete ? "Credit could not be verified" :
      hasDM ? "DM credit recorded on this call" : "No DM credit on this call",
  };
}

async function verifiedLink(ctx: QueryCtx, s: Scope, b: CalvanaBooking, warnings: Set<string>,
  originalId?: Id<"meetings">) {
  const { tenantId, workspaceId } = s.conn;
  const obj = await objectState(ctx, tenantId, b.id);
  if (obj && obj.workspaceId !== workspaceId) throw changed();
  const local = await readLiveQueryRows(ctx.db.query("meetings")
    .withIndex("by_tenantId_and_calvanaBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("calvanaBookingId", b.id)), 16);
  if (local.capped) warnings.add(incomplete);
  if (!obj?.meetingId && !local.rows.length) return;
  const meeting = await meetingFor(ctx, tenantId, b.id, obj?.meetingId);
  const deal = meeting && await ctx.db.get("opportunities", meeting.opportunityId);
  const lead = deal?.tenantId === tenantId && await ctx.db.get("leads", deal.leadId);
  if (!meeting || !deal || !lead || lead.tenantId !== tenantId ||
      (obj?.leadId && obj.leadId !== lead._id)) {
    warnings.add("The booking link and CRM records do not agree. Check the meeting and deal before importing.");
    return;
  }
  if (local.rows.some((m) => m._id !== meeting._id && m.status === "scheduled"))
    warnings.add("Another scheduled meeting uses this booking ID.");
  const matches = sameSlot(meeting, b);
  if (!matches || obj?.driftReceiptId) warnings.add("Check the slot, host and status against the current invitation.");
  let original;
  if (originalId && originalId !== meeting._id) {
    const first = await meetingFor(ctx, tenantId, b.id, originalId);
    if (first?.opportunityId === deal._id) original = await callEvidence(ctx, first, warnings);
    else warnings.add(incomplete);
  }
  return {
    lead,
    linked: {
      ...await callEvidence(ctx, meeting, warnings), sameSlot: matches,
      stage: deal.stage, outcome: deal.outcome, original,
    },
  };
}

// A previous invitation is a reason to investigate, never a person match.
async function previousCall(ctx: QueryCtx, s: Scope, b: CalvanaBooking, warnings: Set<string>) {
  if (!b.prospect) return;
  const { tenantId, workspaceId } = s.conn;
  const call = await ctx.db.query("meetings")
    .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
      q.eq("tenantId", tenantId).eq("calvanaProspectId", b.prospect!.id)).order("desc").first();
  if (!call || call.calvanaBookingId === b.id) return;
  const obj = call.calvanaBookingId && await objectState(ctx, tenantId, call.calvanaBookingId);
  const deal = await ctx.db.get("opportunities", call.opportunityId);
  if (!obj || obj.workspaceId !== workspaceId || call.bookingProvider !== "calvana" || deal?.tenantId !== tenantId) {
    warnings.add(incomplete);
    return;
  }
  warnings.add("This Calvana prospect has another meeting in Magnus. Compare both calls before linking a person.");
  return { id: call._id, at: call.scheduledAt, status: call.status, stage: deal.stage, outcome: deal.outcome };
}

function heldReason(row: Doc<"calvanaReceipts">) {
  if (row.waitingFor) return "Match this invitation to its pending request in the Inbox.";
  // Never return arbitrary provider or worker error text.
  switch (row.reason) {
    case originalImport: return "Magnus found an unlinked schedule copy. Check the person and their existing calls.";
    case WAITING_FOR_EARLIER_BOOKING: return "Waiting for an earlier booking for the same person. Magnus will retry automatically.";
    case OUTSIDE_BOOKING_WINDOW: return "The booking arrived outside Calvana’s active window. Verify the original invitation.";
    case CHANGED_ROUTE: return CHANGED_ROUTE;
    case LATE_BOOKING: return LATE_BOOKING;
    case "The original scheduling task was already used or changed.":
      return "The original scheduling task was already used or changed. Check the return link and deal.";
    case "A prior move or transfer is missing. Replay the booking history.":
    case "The original booking is missing. Sync its history first.":
    case "This change predates a reviewed import. Reconcile the history before applying it.":
    case "The call has a result, payment or later decision. Review it before applying this change.":
    case "Review the existing deal before importing another appointment.":
    case "Verify this return against its original booking task.":
    case "Check the actual calendar, form and host against the approved route.":
    case "Link the Calvana host to a closer.":
    case "Map this calendar to an active program.":
      return row.reason;
    case "Review a missing change to the booking status.":
    case "The previous booking status does not match the current slot.":
      return "The booking status changed. Replay the booking history before reviewing the slot.";
    case "The local history changed. Check bookings again before applying a repair.":
    case "The booking changed. Refresh the booking history and review the new slot.":
      return "The appointment changed. Run Check bookings and review the latest slot.";
    case "Calendar details differ. Replay events before accepting a correction.":
      return "The calendar details differ. Replay events before approving a correction.";
    case "Processing failed. Check the connection and retry.":
      return "Processing failed. Check the connection and retry in the Inbox.";
    default: return workerIssue(row.reason);
  }
}

async function compare(ctx: QueryCtx, s: Scope, b: CalvanaBooking) {
  const { tenantId, workspaceId, catalog } = s.conn;
  const warnings = new Set<string>();
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", b.id)), 50);
  if (rows.some((r) => r.workspaceId !== workspaceId)) throw changed();
  if (capped) warnings.add(incomplete);
  const creation = rows.find((r) => r.type === "booking.created" && !r.baseline);
  const first = creation?.proposal ?? rows.filter((r) => r.baseline && r.proposal)
    .sort((a, b) => a.receivedAt - b.receivedAt)[0]?.proposal;
  const history = {
    origin: creation?.fromLog === false ? "Signed booking" : creation?.fromLog ? "Event log" :
      creation ? "Original event" : rows.some((r) => r.baseline) ? "Schedule copy" : "No creation record available",
    held: rows.filter((r) => r.state === "held").length,
    reasons: [...new Set(rows.filter((r) => r.state === "held").map(heldReason))],
    pending: rows.filter((r) => r.state === "pending").length,
    applied: rows.filter((r) => r.state === "applied").length,
    original: first && { at: first.after, host: first.afterHost, program: first.program, closer: first.afterCloser },
  };
  if (history.pending) warnings.add("Updates are still processing. Check again before deciding.");
  const firstApplied = creation?.state === "applied" ? creation :
    rows.find((r) => r.state === "applied" && r.baseline && !r.proposal?.fromId);
  const link = await verifiedLink(ctx, s, b, warnings, firstApplied?.meetingId);
  const previous = !link ? await previousCall(ctx, s, b, warnings) : undefined;
  const { match, instagram } = await identify(ctx, s, b, warnings);
  if (link && match && match.lead._id !== link.lead._id)
    warnings.add("Today's contact details point to someone other than the linked person.");
  const lead = link?.lead ?? match?.lead;
  if (lead && lead.tenantId !== tenantId) throw changed();
  const person = lead && {
    id: lead._id, name: lead.fullName, email: lead.email, phone: lead.phone,
    via: link ? "Linked meeting" : match?.via === "social_handle" ? "Instagram" : match?.via === "email" ? "Email" : "Phone",
    evidence: await corroboration(ctx, lead, b, instagram, warnings),
    deals: await personHistory(ctx, lead, b, warnings),
  };
  if (b.prospect) {
    const prior = await objectState(ctx, tenantId, b.prospect.id);
    if (prior && prior.workspaceId !== workspaceId) throw changed();
    if (prior?.spam || prior?.deleted || (prior?.leadId && prior.leadId !== lead?._id))
      warnings.add("Check the Calvana prospect and its existing link in Magnus.");
  }
  const programId = s.setup.calendars.find((c) => c.calendarId === b.calendar?.id)?.programId;
  const program = programId && await ctx.db.get("tenantPrograms", programId);
  const closerId = s.setup.hosts.find((h) => h.memberId === b.host?.id)?.userId;
  const current = {
    at: b.startAt, bookedAt: b.bookedAt, status: b.status, attendance: b.attendance,
    host: b.host?.name || catalog.members.find((m) => m.id === b.host?.id)?.name,
    calendar: b.calendar?.name || catalog.calendars.find((c) => c.id === b.calendar?.id)?.name,
    form: b.form?.name || catalog.forms.find((f) => f.id === b.form?.id)?.name,
    closer: await closerName(ctx, tenantId, closerId),
    program: programId === null ? direct : program?.tenantId === tenantId && !program.archivedAt ? program.name : undefined,
    name: b.prospect?.name || [b.prospect?.firstName, b.prospect?.lastName].filter(Boolean).join(" ") || undefined,
    email: b.prospect?.email, phone: b.prospect?.phone, instagram,
  };
  if (!link && b.startAt && closerId && await ctx.db.query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_status_and_scheduledAt", (q) =>
      q.eq("tenantId", tenantId).eq("assignedCloserId", closerId).eq("status", "scheduled")
        .eq("scheduledAt", b.startAt!)).first())
    warnings.add("This closer has a scheduled CRM meeting at the same time. Check both invitations.");
  return { id: b.id, checkedAt: Date.now(), current, history, linked: link?.linked, previous, person, warnings: [...warnings] };
}

type Comparison = Awaited<ReturnType<typeof compare>>;
export const verify = internalQuery({
  args: { ...connection, version: v.number(), approvedAt: v.optional(v.number()), id: v.string(), raw: v.string() },
  handler: async (ctx, args): Promise<Comparison> => {
    const s = await scope(ctx, args);
    if (s.version !== args.version || s.conn.approvedAt !== args.approvedAt) throw changed();
    const data = JSON.parse(args.raw);
    const b = parseCalvanaBooking(data);
    if (b.id !== args.id || (data.workspace_id !== undefined && data.workspace_id !== args.workspaceId)) throw changed();
    return compare(ctx, s, b);
  },
});

// Details are requested for one appointment at a time, never in the batch
// preview. Recheck the active admin and workspace after the provider read.
export const lookup = action({
  args: { id: v.string() },
  handler: async (ctx, { id: input }): Promise<Comparison> => {
    await requireIdentity(ctx);
    const id = input.trim();
    if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id)) throw new ConvexError("Enter a Calvana booking ID.");
    const { conn, actor, version } = await ctx.runQuery(internal.calvana.upcoming.source, {});
    const item = await request(ctx, conn, "/bookings/" + encodeURIComponent(id)).catch(async (error: unknown) => {
      // Even a missing-booking diagnostic belongs only to the same active admin.
      const current = await ctx.runQuery(internal.calvana.upcoming.source, {});
      if (current.actor.tenantId !== actor.tenantId || current.actor.userId !== actor.userId ||
          current.actor.generation !== actor.generation || current.actor.workspaceId !== actor.workspaceId ||
          current.version !== version || current.conn.approvedAt !== conn.approvedAt) throw changed();
      if (error instanceof CalvanaError && error.status === 404)
        throw new ConvexError("Calvana could not find that booking in this workspace.");
      throw providerError(error);
    });
    return ctx.runQuery(internal.calvana.bookingCheck.verify, {
      ...actor, id, version, approvedAt: conn.approvedAt, raw: JSON.stringify(item),
    });
  },
});
