import { ConvexError, v } from "convex/values";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import { meetingAttendanceDisplay } from "../../lib/status-config";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "../_generated/server";
import { inOutcomeQueue } from "../closer/dashboard";
import { inspectBookingIdentity, isPlaceholderPollutedLead } from "../leads/identityResolution";
import { getCalvana, issuedWhileSelected, requireBookingAdmin } from "../lib/bookingProvider";
import { invitationCurrent } from "../lib/bookingSlots";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { blockedReason } from "../pipeline/blocked";
import { WAITING_FOR_EARLIER_BOOKING } from "../pipeline/holdOrder";
import { requireIdentity } from "../requireIdentity";
import { providerError, request } from "./api";
import { applySlot } from "./apply";
import { bookingInputs, CHANGED_ROUTE, LATE_BOOKING, latestProspectMeeting, OUTSIDE_BOOKING_WINDOW } from "./bookings";
import { compareHistory, historyIssue, historyLog, readHistory, retention, sameInvitation, type CancellationProof, type EventCheck, type OriginalProof } from "./bookingHistory";
import { bookingFields, canonical, checkChange, matchesCancellation, predatesImport } from "./cancellation";
import { sha256Hex } from "../lib/secretBox";
import { CalvanaError, CalvanaResponseTooLarge } from "./client";
import { contactAnswers, contactHold, originalHandleQuestion } from "./contactAnswers";
import { contactReviewRequired, slotContact } from "./objects";
import { CALVANA_EVENT_TYPES, parseCalvanaBooking, repeatedContactEmail, type CalvanaBooking } from "./events";
import { heldImportState } from "./heldImport";
import { checkImport, importReadback, savedImport, type ImportPlan } from "./importReview";
import { qualifiedReviewAvailable, type QualifiedConsent } from "./qualifiedImport";
import { objectState, recordApplied, resumeQueue, retainedCreation } from "./inbox";
import { uncertainRoster } from "./rosterHistory";
import { originalImport, reviewPerson } from "./inboxQueue";
import { legacyProof, type LegacyProof } from "./legacyCancellation";
import { checkLegacyRoute } from "./legacyRoute";
import { compareLinkedHistory, linkedLog, linkedState, readLinkedHistory } from "./linkedHistory";
import { expiredReview, readLinkedReview, siblingProof, siblingSource } from "./linkedSibling";
import {
  applyLinked, changedReview, expiredContactReview, joinedReviewAvailable, linkedPlan, linkedReadback,
  type JoinedConsent, type LinkedPlan,
} from "./linkedReview";
import { noInstagramQuestion } from "./routeHistory";
import { sameSlot } from "./sync";
import type { BookingTimeExclusion } from "./trackedCredit";
import { checkSchedule, otherAppointments, reviewBooking, reviewCancellation, verifiedCredit, type ScheduleCheck } from "./reviewed";
import { activeSetup, commitCandidate, connection, rejectedBooking, scope, workerIssue } from "./upcoming";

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
      id: call._id, at: call.scheduledAt, status: call.status, canceledAt: call.canceledAt,
      provider: call.bookingProvider ?? "calendly",
      sameTime: call.scheduledAt === b.startAt, linked: call.calvanaBookingId === b.id,
    }));
    if (calls.some((call) => call.sameTime && !call.linked))
      warnings.add("This person has another call at the same time. Check both invitations.");
    deals.push({
      id: deal._id, source: deal.source, stage: deal.stage, outcome: deal.outcome, createdAt: deal.createdAt,
      lostAt: deal.lostAt,
      closer: await closerName(ctx, tenantId, deal.assignedCloserId), calls,
    });
  }
  return deals;
}

async function corroboration(ctx: QueryCtx, lead: Lead, b: CalvanaBooking, handle: string | undefined,
  warnings: Set<string>) {
  const evidence: string[] = [];
  let priorCapture;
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
    priorCapture = capture.submission;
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
  return { evidence, priorCapture };
}

// A reviewed form still blocks automatic matching. Distinguish that
// restriction from real outstanding work, including conflicting replays
// that do not advance the form's observed revision.
async function settledReview(
  ctx: QueryCtx, { tenantId, workspaceId }: Scope["conn"], b: CalvanaBooking,
  review: NonNullable<Doc<"calvanaObjects">["heldReview"]>,
) {
  if (!b.submissionId) return false;
  const form = await objectState(ctx, tenantId, b.submissionId);
  if (!form || form.workspaceId !== workspaceId || form.bookingId !== b.id || form.deleted || form.spam ||
      form.observed !== form.applied || (review.kind === "setter" ? form.setterReview?.receiptId :
        form.contactReviewReceiptId) !== review.receiptId) return false;
  for (const state of ["held", "pending"] as const) {
    if (await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_state_and_revision",
      q => q.eq("tenantId", tenantId).eq("subjectId", form.subjectId).eq("state", state)).first()) return false;
  }
  return true;
}

async function identify(
  ctx: QueryCtx, s: Scope, b: CalvanaBooking, warnings: Set<string>, contactCheck?: unknown,
  held?: { row: Doc<"calvanaReceipts">; data: unknown; prospect?: Doc<"calvanaObjects"> | null },
  review?: Doc<"calvanaObjects">["heldReview"],
) {
  const route = s.setup.forms.find((f) => f.formId === b.form?.id);
  let submitted: string | undefined;
  try {
    const { identity, submission } = await bookingInputs(ctx, s.conn, b, route);
    if (repeatedContactEmail(contactCheck, route?.handleQuestion)) identity.socialHandle = undefined;
    if (submission && submission.workspaceId !== s.conn.workspaceId) throw changed();
    const instagram = identity.socialHandle && normalizeInstagramHandle(identity.socialHandle.rawValue);
    if (held) {
      // A different text field can itself match a CRM identifier. Check
      // the original question and both answers before any person lookup.
      const original = await retainedCreation(s.conn, held.row);
      const saved = original?.booking;
      const answer = saved?.answers?.find(a => a.id === route?.handleQuestion);
      const prior = held.prospect;
      if (!instagram || !original || !saved || !answer ||
          saved.form?.id !== b.form?.id || saved.submissionId !== b.submissionId ||
          saved.prospect?.id !== b.prospect?.id || saved.bookedAt !== b.bookedAt ||
          prior?.deleted || prior?.spam || prior?.observed !== prior?.applied ||
          (submission && (submission.deleted || submission.spam || submission.applied !== submission.observed)) ||
          !contactAnswers(s.conn, saved, JSON.parse(original.raw).data.object).instagram ||
          !contactAnswers(s.conn, b, held.data).instagram || normalizeInstagramHandle(answer.value) !== instagram ||
          !await originalHandleQuestion(ctx, s.conn, saved.form?.id, saved.bookedAt)) {
        warnings.add(workerIssue(held.row.reason));
        warnings.add("Check the original form answers and Instagram question before matching this booking.");
        return {};
      }
      submitted = instagram;
    }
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
    const restricted = review && error instanceof ConvexError && error.data === "Hold: " + contactReviewRequired &&
      await settledReview(ctx, s.conn, b, review);
    warnings.add(restricted
      ? "Magnus couldn’t match these contact details automatically. An earlier review or incomplete history limits this check."
      : reason);
    // A phone-only hold can still have a submitted, unrecognized handle.
    // Keep this separate from the evidence used for person and deal review.
    return { displayInstagram: blockedReason(error) === "phone_match_new_email" ? submitted : undefined };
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
    acquisition: !complete ? "Credit could not be verified" : hasDM ? "DM credit recorded on this call" : undefined,
  };
}

// Check the same server selection and ended-call filter as the closer's
// Today page. Only a boolean about this verified meeting leaves this query.
async function needsOutcome(
  ctx: QueryCtx, meeting: Doc<"meetings">, b: CalvanaBooking, reviewedAttendance = false,
) {
  const evidence = meeting.calvanaEvidence;
  return (b.attendance === "conducted" || (reviewedAttendance && b.attendance === "no_show_prospect")) &&
    b.outcome?.status === b.attendance &&
    evidence?.attendance === b.attendance && evidence.outcome === b.outcome.status &&
    evidence.outcomeRecordedBy === b.outcome.recordedBy && evidence.outcomeRecordedAt === b.outcome.recordedAt &&
    meetingAttendanceDisplay(meeting, Date.now()) === "not_recorded" &&
    await invitationCurrent(ctx, meeting) && await inOutcomeQueue(ctx, meeting);
}

async function verifiedLink(ctx: QueryCtx, s: Scope, b: CalvanaBooking, warnings: Set<string>,
  obj: Doc<"calvanaObjects"> | null, reviewedAttendance: boolean, originalId?: Id<"meetings">) {
  const { tenantId, workspaceId } = s.conn;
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
  const duplicate = local.rows.some((m) => m._id !== meeting._id && m.status === "scheduled");
  if (duplicate) warnings.add("Another scheduled meeting uses this booking ID.");
  const matches = sameSlot(meeting, b, await slotContact(ctx, s.conn, meeting, b));
  if (!matches || obj?.driftReceiptId) warnings.add("Check the slot, host and status against the current invitation.");
  let original;
  if (originalId && originalId !== meeting._id) {
    const first = await meetingFor(ctx, tenantId, b.id, originalId);
    if (first?.opportunityId === deal._id) original = await callEvidence(ctx, first, warnings);
    else warnings.add(incomplete);
  }
  const current = await callEvidence(ctx, meeting, warnings);
  const queued = matches && !duplicate && !warnings.has(incomplete) &&
    (obj?.linkedReview?.effect !== "moveAttendance" || reviewedAttendance) &&
    await needsOutcome(ctx, meeting, b, reviewedAttendance && obj?.meetingId === meeting._id);
  // Only a complete credit read on a verified appointment can show a
  // pending referral. An unrelated queued update doesn't decide credit.
  let uncredited = "No DM credit on this call";
  if (obj?.campaignReview?.kind === "possibleCarryover") {
    if (!obj.reviewedSourceDigest || obj.meetingId !== meeting._id || !originalId ||
        !matches || obj.driftReceiptId || duplicate || warnings.has(incomplete)) {
      uncredited = "Credit could not be verified";
    } else if (!current.acquisition && !original?.acquisition) {
      uncredited = "DM credit pending review";
      warnings.add("When this call was booked, its campaign matched an earlier reviewed booking. Calvana can reuse tracking, so check DM credit for this call.");
    }
  }
  return {
    lead,
    unique: !duplicate && !local.capped,
    linked: {
      ...current, acquisition: current.acquisition ?? uncredited, sameSlot: matches,
      ...(queued ? { needsOutcome: true as const } : {}),
      stage: deal.stage, outcome: deal.outcome,
      original: original && { ...original, acquisition: original.acquisition ?? uncredited },
    },
  };
}

// A previous invitation is a reason to investigate, never a person match.
async function previousCall(ctx: QueryCtx, s: Scope, b: CalvanaBooking, warnings: Set<string>) {
  if (!b.prospect) return;
  const { tenantId, workspaceId } = s.conn;
  const call = await latestProspectMeeting(ctx, tenantId, b.prospect.id);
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

function heldReason(row: Doc<"calvanaReceipts">, checkHere: boolean) {
  if (row.protectedDelivery) return checkChange;
  if (row.waitingFor) return "Match this invitation to its pending request in the Inbox.";
  // Never return arbitrary provider or worker error text.
  switch (row.reason) {
    case reviewPerson: return reviewPerson;
    case originalImport: return "Magnus found an unlinked schedule copy. Check the person and their existing calls.";
    case WAITING_FOR_EARLIER_BOOKING: return "Waiting for an earlier booking for the same person. Magnus will retry automatically.";
    case OUTSIDE_BOOKING_WINDOW: return "The booking arrived outside Calvana’s active window. Verify the original invitation.";
    case CHANGED_ROUTE: return CHANGED_ROUTE;
    case uncertainRoster: return uncertainRoster;
    case LATE_BOOKING: return LATE_BOOKING;
    case "The original scheduling task was already used or changed.":
      return "The original scheduling task was already used or changed. Check the return link and deal.";
    case "A prior move or transfer is missing. Replay the booking history.":
    case "The original booking is missing. Sync its history first.":
    case predatesImport:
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
      return checkHere ? "Earlier processing failed. Review the booking history here." :
        "Processing failed. Check the connection and retry in the Inbox.";
    default: return workerIssue(row.reason);
  }
}

async function compare(
  ctx: QueryCtx, s: Scope, b: CalvanaBooking, data: unknown,
  others?: ScheduleCheck | null, log?: typeof historyLog.type,
  legacy?: "inspect" | LegacyProof, reviewReceiptId?: Id<"calvanaReceipts">, reviewLinkedContactAnswers?: boolean,
) {
  const { tenantId, workspaceId, catalog } = s.conn;
  const warnings = new Set<string>();
  const tracking = await objectState(ctx, tenantId, b.id);
  // Only an unapplied original needs room for several sealed event bodies.
  // Ordinary live calls and untracked schedule copies keep the standard cap.
  const pendingOriginal = tracking?.applied === -1 && !tracking.meetingId && b.bookedAt && b.bookedAt < s.cutover;
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", b.id)), 50, undefined, pendingOriginal ? 2560 * 1024 : undefined);
  if (rows.some((r) => r.workspaceId !== workspaceId)) throw changed();
  const creation = rows.find((r) => r.type === "booking.created" && !r.baseline);
  const receiptIds = new Set(rows.map((row) => row._id));
  const truncated = capped || rows.some((row) => row.coveredBy && !receiptIds.has(row.coveredBy));
  if (truncated) warnings.add(incomplete);
  const first = creation?.proposal ?? rows.filter((r) => r.baseline && r.proposal)
    .sort((a, b) => a.receivedAt - b.receivedAt)[0]?.proposal;
  const historical = !truncated && creation?.state === "held" && !tracking?.meetingId &&
    creation.occurredAt < s.cutover && !creation.waitingFor && !creation.proposal?.requiresOwner;
  let eventCheck: EventCheck | undefined;
  let original: OriginalProof | undefined;
  let canceled: CancellationProof | undefined;
  if (historical) {
    if (creation.occurredAt < Date.now() - retention) {
      eventCheck = { verified: false, message: "This booking predates Calvana’s 30-day event history.", changes: [] };
    } else if (log !== undefined) {
      ({ check: eventCheck, proof: original, cancellation: canceled } = await compareHistory(s.conn, data, rows, tracking, log));
    }
  }
  const audit = tracking?.canceledBeforeImport;
  // Never fetch an arbitrary receipt supplied by a client. Only compare
  // a held row from this booking's tenant- and workspace-checked history.
  const selected = reviewReceiptId && rows.find((r) => r._id === reviewReceiptId && r.state === "held");
  const held = rows.filter((r) => r.state === "held");
  const checkHere = !!tracking?.linkedConflict || (!!tracking?.meetingId && held.some((r) => r.reason === predatesImport));
  const history = {
    reconciled: await linkedReadback(tracking, data),
    retiredImport: importReadback(rows.find(r => r.importReview)),
    canceledBeforeImport: audit && {
      canceledAt: audit.canceledAt, reviewedAt: audit.reviewedAt, revision: audit.revision,
      previousMatches: selected ? !truncated && await matchesCancellation(s.conn, tracking, selected, data) : undefined,
      needsReview: truncated || tracking.observed !== audit.revision || tracking.reviewedThrough !== audit.revision ||
        rows.some((r) => r.state !== "ignored") || audit.receipts.some((id) => !receiptIds.has(id)) ||
        await sha256Hex(canonical(bookingFields(data))) !== audit.terminal.invitation,
    },
    origin: creation?.fromLog === false ? "Signed booking" : creation?.fromLog ? "Event log" :
      creation ? "Original event" : rows.some((r) => r.baseline) ? "Schedule copy" : "No creation record available",
    held: held.length,
    reasons: [...new Set(held.map((r) => heldReason(r, checkHere)))],
    pending: rows.filter((r) => r.state === "pending").length,
    applied: rows.filter((r) => r.state === "applied").length,
    observedRevision: tracking?.observed,
    appliedRevision: tracking?.applied,
    eventCheck,
    truncated,
    receipts: rows.map(({ _id, type, state, revision, coveredBy, fromLog, baseline, protectedDelivery }) => ({
      id: _id, state, revision: protectedDelivery?.revision ?? revision,
      type: protectedDelivery?.kind === "conflict" ? "Conflicting delivery" :
        protectedDelivery?.kind === "snapshot" ? "Changed schedule copy" :
        protectedDelivery?.kind === "alias" ? "Equivalent delivery" :
        type === "booking.snapshot" || CALVANA_EVENT_TYPES.some((kind) => kind === type) ? type : "Unknown event",
      delivery: baseline || protectedDelivery?.kind === "snapshot" ? undefined :
        fromLog === false ? "Signed webhook" : fromLog ? "Seen in event log" : "Unknown origin",
      coveredBy: coveredBy && receiptIds.has(coveredBy) ? coveredBy : undefined,
    })),
    original: first && { at: first.after, host: first.afterHost, program: first.program, closer: first.afterCloser },
  };
  if (history.pending && !original && !canceled) warnings.add(historical && rows.some((r) => r.state === "pending" && r.revision > creation.revision)
    ? "Later changes are waiting for review of the original booking."
    : "Updates are still processing. Check again before deciding.");
  const firstApplied = creation?.state === "applied" ? creation :
    rows.find((r) => r.state === "applied" && r.baseline && !r.proposal?.fromId);
  const reviewedAttendance = (history.reconciled?.effect === "attendance" ||
    history.reconciled?.effect === "moveAttendance") && !history.reconciled.changed;
  const link = await verifiedLink(ctx, s, b, warnings, tracking, reviewedAttendance, firstApplied?.meetingId);
  const previous = !link ? await previousCall(ctx, s, b, warnings) : undefined;
  const prior = b.prospect && await objectState(ctx, tenantId, b.prospect.id);
  if (prior && prior.workspaceId !== workspaceId) throw changed();
  const review = tracking?.heldReview;
  const settled = review && (review.kind === "setter" || review.kind === "person") &&
    link?.unique && link.linked.sameSlot && !tracking.driftReceiptId &&
    !truncated && !history.held && !history.pending && tracking.applied === tracking.observed &&
    tracking.applied >= review.through && creation?._id === review.receiptId &&
    creation.state === "applied" && creation.meetingId === link.linked.id;
  const { match, instagram, displayInstagram } = await identify(ctx, s, b, warnings,
    reviewLinkedContactAnswers && link && b.status === "cancelled" ? data : undefined,
    !link && creation && creation.occurredAt >= s.cutover && contactHold(creation)
      ? { row: creation, data, prospect: prior } : undefined,
    settled ? review : undefined);
  if (link && match && match.lead._id !== link.lead._id)
    warnings.add("Today's contact details point to someone other than the linked person.");
  const lead = link?.lead ?? match?.lead;
  if (lead && lead.tenantId !== tenantId) throw changed();
  const proof = lead && await corroboration(ctx, lead, b, instagram, warnings);
  const person = lead && {
    id: lead._id, name: lead.fullName, email: lead.email, phone: lead.phone,
    via: link ? "Linked meeting" : match?.via === "social_handle" ? "Instagram" : match?.via === "email" ? "Email" : "Phone",
    evidence: proof?.evidence ?? [],
    deals: await personHistory(ctx, lead, b, warnings),
  };
  if (prior?.spam || prior?.deleted || (prior?.leadId && prior.leadId !== lead?._id))
    warnings.add("Check the Calvana prospect and its existing link in Magnus.");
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
    email: b.prospect?.email, phone: b.prospect?.phone,
    instagram: instagram ?? displayInstagram,
  };
  if (!link && !canceled && !audit && b.startAt && closerId && await ctx.db.query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_status_and_scheduledAt", (q) =>
      q.eq("tenantId", tenantId).eq("assignedCloserId", closerId).eq("status", "scheduled")
        .eq("scheduledAt", b.startAt!)).first())
    warnings.add("This closer has a scheduled CRM meeting at the same time. Check both invitations.");
  const decision = !link && !warnings.size && lead && instagram && (original || history.origin === "Schedule copy") &&
    b.status === "scheduled" && b.startAt && (b.startAt > Date.now() || original?.elapsed) &&
    b.bookedAt && b.bookedAt < s.cutover
    ? await reviewBooking(ctx, s, b, lead, instagram, proof?.priorCapture, others, original, legacy) : undefined;
  const recovery = decision && "consent" in decision ? decision.consent : undefined;
  const cancellation = canceled && !link && !warnings.size && lead && instagram && match?.via === "social_handle"
    ? await reviewCancellation(ctx, s, b, lead, instagram, proof?.priorCapture, canceled, others) : undefined;
  if (cancellation?.issue) warnings.add(cancellation.issue);
  if (canceled && !cancellation && !warnings.size)
    warnings.add("Verify the Instagram match, Lead Gen capture and Slack qualification before reviewing this cancellation.");
  // A cleared selection can prevent identification altogether. Explain it
  // without running the approval path on a person we couldn't identify.
  const missingQuestion = !link && original && !instagram && b.form &&
    s.setup.forms.some((f) => f.formId === b.form?.id && !f.handleQuestion);
  return {
    details: {
      id: b.id, checkedAt: Date.now(), current, history, linked: link?.linked, previous, person, warnings: [...warnings],
      cancellation: cancellation?.consent,
      reconciliation: undefined as LinkedPlan | undefined,
      retirement: undefined as ImportPlan | undefined,
      reconciliationIssue: undefined as string | undefined,
      recovery, recoveryIssue: decision && "issue" in decision ? decision.issue : missingQuestion ? noInstagramQuestion : undefined,
    },
    approval: decision && "candidate" in decision ? decision : undefined,
    cancellationProof: cancellation?.proof,
    forms: cancellation?.forms ?? decision?.forms ?? [],
    invitation: decision && "issue" in decision ? decision.invitation : undefined,
    needsLog: historical && !eventCheck,
  };
}

const comparison = {
  ...connection, version: v.number(), approvedAt: v.optional(v.number()), id: v.string(), raw: v.string(),
};
const schedule = v.union(v.object({
  contacts: v.array(v.string()), checked: v.array(v.string()), routeDigest: v.optional(v.string()),
  elapsed: v.optional(v.literal(true)), cancellation: v.optional(v.literal(true)),
}), v.null());
type Comparison = Awaited<ReturnType<typeof compare>>["details"];

type ComparisonInput = {
  tenantId: Id<"tenants">; userId: Id<"users">; workspaceId: string; generation: number;
  version: number; approvedAt?: number; rosterAt?: number; id: string; raw: string;
};

async function readCase(ctx: QueryCtx, args: ComparisonInput & {
  others?: ScheduleCheck | null; log?: typeof historyLog.type; legacy?: "inspect" | LegacyProof;
  reviewReceiptId?: Id<"calvanaReceipts">; reviewLinkedContactAnswers?: boolean;
}) {
  const s = await scope(ctx, args);
  if (s.version !== args.version || s.conn.approvedAt !== args.approvedAt || s.conn.rosterAt !== args.rosterAt) throw changed();
  const data = JSON.parse(args.raw);
  const b = parseCalvanaBooking(data);
  if (b.id !== args.id || (data.workspace_id !== undefined && data.workspace_id !== args.workspaceId)) throw changed();
  return { s, b, ...await compare(ctx, s, b, data, args.others, args.log, args.legacy, args.reviewReceiptId,
    args.reviewLinkedContactAnswers) };
}

// Capture the local evidence before any provider reads. A held import
// alongside a live creation is separate from an applied schedule copy.
export const lookupSource = internalQuery({
  args: { id: v.string(), reviewLinkedHistory: v.optional(v.boolean()), reviewLinkedCancellations: v.optional(v.boolean()) },
  handler: async (ctx, { id, reviewLinkedHistory, reviewLinkedCancellations }) => {
    const { conn, actor, version } = await scope(ctx);
    const state = reviewLinkedHistory ? await linkedState(ctx, conn, id) : undefined;
    const copy = reviewLinkedHistory && !state ? await heldImportState(ctx, conn, id) : undefined;
    const sibling = reviewLinkedCancellations ? await siblingSource(ctx, state) : undefined;
    return { conn, actor, version, stamp: state?.stamp, copyStamp: copy?.stamp, capped: state?.capped ?? copy?.capped, sibling };
  },
});

const joinedVersion = v.literal("joined-v1");
const joinedConsent = v.optional(v.object({ version: joinedVersion, expiresAt: v.number() }));
const qualifiedVersion = v.literal("qualified-v1");
const qualifiedConsent = v.optional(v.object({ version: qualifiedVersion, expiresAt: v.number() }));

export const verify = internalQuery({
  args: { ...comparison, others: v.optional(schedule), log: v.optional(historyLog),
    linkedLog: v.optional(linkedLog), heldImportLog: v.optional(linkedLog), qualifiedConsent, joinedConsent,
    sibling: v.optional(siblingProof), contactExpiresAt: v.optional(v.number()),
    reviewLinkedChanges: v.optional(v.boolean()),
    reviewLinkedMoves: v.optional(v.boolean()), reviewLinkedCancellations: v.optional(v.boolean()),
    reviewLinkedContactAnswers: v.optional(v.boolean()), reviewHeldImport: v.optional(v.boolean()),
    reviewReceiptId: v.optional(v.id("calvanaReceipts")),
    legacy: v.optional(v.union(v.literal("inspect"), legacyProof)) },
  handler: async (ctx, args) => {
    const { s, b, details, forms, needsLog, invitation } = await readCase(ctx, args);
    if ((!args.joinedConsent && details.history.reconciled?.effect === "moveAttendance") ||
        (!args.reviewLinkedMoves && details.history.reconciled?.effect === "move") ||
        (!args.reviewLinkedCancellations && details.history.reconciled?.effect === "cancelOnly"))
      details.history.reconciled = undefined;
    if (args.heldImportLog) {
      if (details.recovery || details.cancellation || needsLog || args.linkedLog) throw changed();
      // Keep the ordinary link warning if the relationship broke during the read.
      if (details.linked) {
        const result = await checkImport(ctx, s, b, JSON.parse(args.raw), args.heldImportLog,
          !!args.reviewHeldImport && !details.warnings.length, args.qualifiedConsent);
        details.history.eventCheck = result.check;
        details.retirement = result.labels && result.plan ? { ...result.plan, labels: result.labels } : result.plan;
      }
    } else if (args.linkedLog) {
      if (!details.linked || details.recovery || details.cancellation || needsLog) throw changed();
      const state = await linkedState(ctx, s.conn, b.id);
      details.history.eventCheck = await compareLinkedHistory(s.conn, b, args.linkedLog, state);
      if (args.reviewLinkedChanges && args.linkedLog.events) {
        const result = await linkedPlan(ctx, s, state, JSON.parse(args.raw), b, args.linkedLog,
          args.reviewLinkedCancellations ? args.sibling : undefined,
          args.reviewLinkedContactAnswers ? args.contactExpiresAt : undefined,
          args.reviewLinkedMoves ? args.joinedConsent : undefined);
        if (typeof result === "string") details.reconciliationIssue = result;
        else if (result.plan.effect === "move" && !args.reviewLinkedMoves)
          details.reconciliationIssue = "Refresh Magnus to review the new time and host.";
        else {
          details.reconciliation = result.plan;
          details.history.eventCheck.message = "The invitation matches the latest event. Review the changes below before applying them.";
          details.warnings = details.warnings.filter((w) => w !== "Updates are still processing. Check again before deciding.");
        }
      }
    }
    // Only the first internal check needs sealed copies for enrichment.
    return { details, needsLog, invitation, forms: args.others === undefined ? forms : [] };
  },
});

// A schedule copy with one missing legacy fact needs independent evidence.
// Keep the invitation and proof inside the actions. Even an unsuccessful
// provider check must refresh the caller's permissions and local history.
async function firstCheck(ctx: ActionCtx, input: ComparisonInput, inspect: boolean) {
  const verify = internal.calvana.bookingCheck.verify;
  const initial = await ctx.runQuery(verify, { ...input, legacy: inspect ? "inspect" : undefined });
  if (!initial.invitation) return { checked: initial, legacy: undefined };
  const result = await ctx.runAction(internal.calvana.legacyCalendly.readCancellation,
    { invitation: initial.invitation });
  const legacy = "proof" in result ? result.proof : undefined;
  const checked = await ctx.runQuery(verify, { ...input, legacy: legacy ?? "inspect" });
  if (checked.needsLog || (checked.details.recovery && !checked.details.recovery.prior?.providerCanceledAt))
    throw changed();
  if ("issue" in result && checked.invitation) checked.details.recoveryIssue = result.issue;
  return { checked, legacy };
}

// A failed provider read can bypass the final query or mutation. Recheck
// access before returning any details about this invitation.
async function recheckAccess(ctx: ActionCtx, { actor, conn, version }: Pick<Scope, "actor" | "conn" | "version">) {
  const current = await ctx.runQuery(internal.calvana.upcoming.source, {});
  if (current.actor.tenantId !== actor.tenantId || current.actor.userId !== actor.userId ||
      current.actor.generation !== actor.generation || current.actor.workspaceId !== actor.workspaceId ||
      current.version !== version || current.conn.approvedAt !== conn.approvedAt || current.conn.rosterAt !== conn.rosterAt) throw changed();
}

// Details are requested for one appointment at a time, never in the batch
// preview. Recheck the active admin and workspace after the provider read.
export const lookup = action({
  args: { id: v.string(), reviewOriginals: v.optional(v.boolean()), reviewRouteGaps: v.optional(v.boolean()),
    reviewLegacyCancellation: v.optional(v.boolean()), reviewTrackedOriginals: v.optional(v.boolean()),
    reviewElapsedOriginals: v.optional(v.boolean()), reviewCancellations: v.optional(v.boolean()),
    reviewLinkedHistory: v.optional(v.boolean()), reviewLinkedChanges: v.optional(v.boolean()),
    reviewLinkedMoves: v.optional(v.boolean()), reviewLinkedCancellations: v.optional(v.boolean()),
    reviewLinkedContactAnswers: v.optional(v.boolean()), reviewHeldImport: v.optional(v.boolean()),
    reviewJoinedMoves: v.optional(joinedVersion),
    reviewQualifiedImport: v.optional(qualifiedVersion), reviewReceiptId: v.optional(v.id("calvanaReceipts")) },
  handler: async (ctx, { id: idText, reviewOriginals, reviewRouteGaps, reviewLegacyCancellation,
    reviewTrackedOriginals, reviewElapsedOriginals, reviewCancellations, reviewLinkedHistory,
    reviewLinkedChanges, reviewLinkedMoves, reviewLinkedCancellations, reviewLinkedContactAnswers,
    reviewHeldImport, reviewQualifiedImport, reviewJoinedMoves, reviewReceiptId }): Promise<Comparison> => {
    await requireIdentity(ctx);
    const id = idText.trim();
    if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id)) throw new ConvexError("Enter a Calvana booking ID.");
    const { conn, actor, version, stamp, copyStamp, capped, sibling } = await ctx.runQuery(
      internal.calvana.bookingCheck.lookupSource, { id, reviewLinkedHistory,
        reviewLinkedCancellations: reviewLinkedChanges && reviewLinkedCancellations });
    const path = "/bookings/" + encodeURIComponent(id);
    const currentBooking = (refresh = false) => request(ctx, conn, path, {
      history: true, maxResponseBytes: stamp || copyStamp ? 1024 * 1024 : undefined,
    }).catch(async (error: unknown) => {
      await recheckAccess(ctx, { actor, conn, version });
      if (error instanceof CalvanaResponseTooLarge) throw new ConvexError(historyIssue("large"));
      if (error instanceof CalvanaError && error.status === 404)
        throw new ConvexError("Calvana could not find that booking in this workspace.");
      if (refresh && error instanceof CalvanaError && [401, 403, 429].includes(error.status)) throw error;
      throw providerError(error);
    });
    const started = Date.now();
    const item = await currentBooking();
    const input = { ...actor, id, version, approvedAt: conn.approvedAt, raw: JSON.stringify(item), reviewReceiptId,
      reviewLinkedMoves, reviewLinkedCancellations,
      joinedConsent: reviewJoinedMoves && { version: reviewJoinedMoves, expiresAt: started + 120_000 },
      reviewLinkedContactAnswers: !!stamp && !sibling && reviewLinkedChanges && reviewLinkedContactAnswers };
    if ((stamp || copyStamp) && new TextEncoder().encode(input.raw).length > 768 * 1024) {
      await recheckAccess(ctx, { actor, conn, version });
      throw new ConvexError(historyIssue("large"));
    }
    let log: typeof historyLog.type | undefined;
    const initial = await firstCheck(ctx, input, !!reviewLegacyCancellation);
    let checked = initial.checked;
    if (stamp || copyStamp) {
      if (checked.needsLog || checked.details.cancellation || checked.details.recovery) throw changed();
      if (!checked.details.linked) {
        if (copyStamp) return checked.details;
        throw changed();
      }
      if (capped) {
        checked.details.history.eventCheck = { verified: false, message: historyIssue("large"), changes: [] };
        return checked.details;
      }
      if (copyStamp) {
        // A failed history refresh must leave the initial invitation visible.
        // The final query checks authorization and local evidence either way.
        const copy = await readLinkedHistory(ctx, conn, id, copyStamp,
          () => request(ctx, conn, path, { history: true, maxResponseBytes: 768 * 1024 }), true);
        const final = await ctx.runQuery(internal.calvana.bookingCheck.verify, {
          ...input, raw: copy.raw ?? input.raw, heldImportLog: copy.log, reviewHeldImport,
          qualifiedConsent: reviewQualifiedImport && { version: reviewQualifiedImport, expiresAt: started + 120_000 },
        });
        return final.details;
      }
      const linked = await readLinkedReview(ctx, conn, id, stamp!, () => currentBooking(true),
        reviewLinkedChanges, sibling, started, input.reviewLinkedContactAnswers)
        .catch(async (error: unknown) => {
          await recheckAccess(ctx, { actor, conn, version });
          throw error;
        });
      const final = await ctx.runQuery(internal.calvana.bookingCheck.verify, {
        ...input, raw: linked.raw ?? input.raw, linkedLog: linked.log, reviewLinkedChanges, sibling: linked.sibling,
        contactExpiresAt: linked.contactExpiresAt,
      });
      return final.details;
    }
    if (checked.needsLog) {
      const history = await readHistory(ctx, conn, id, () => currentBooking(true));
      log = history.log;
      input.raw = history.raw ?? input.raw;
      checked = await ctx.runQuery(internal.calvana.bookingCheck.verify, { ...input, log });
      if (checked.needsLog || (checked.details.recovery && !checked.details.recovery.original)) throw changed();
    }
    const { details, forms } = checked;
    if (details.cancellation) {
      if (!reviewCancellations) return { ...details, cancellation: undefined };
      const current = parseCalvanaBooking(JSON.parse(input.raw));
      const others = await otherAppointments(ctx, conn, current, forms).catch(async (error: unknown) => {
        await recheckAccess(ctx, { actor, conn, version });
        throw providerError(error);
      });
      // An invitation can be restored while a schedule is being paginated.
      const fresh = await readHistory(ctx, conn, id, () => currentBooking(true));
      const final = await ctx.runQuery(internal.calvana.bookingCheck.verify, {
        ...input, raw: fresh.raw ?? input.raw, log: fresh.log, others,
      });
      if (final.details.recovery || (final.details.cancellation &&
          final.details.cancellation.key !== details.cancellation.key)) throw changed();
      return final.details;
    }
    if (!details.recovery) return details;
    // Older tabs describe a schedule copy and cannot show the revision
    // chain, so they must never receive an approval key for an original.
    const canShow = (result: Comparison) => !result.recovery?.original ||
      (reviewOriginals && (!result.recovery.original.assignmentNotes?.length || reviewRouteGaps) &&
        (!result.recovery.original.tracked || reviewTrackedOriginals) &&
        (!result.recovery.original.elapsed || reviewElapsedOriginals));
    if (!canShow(details)) {
      return { ...details, recovery: undefined, recoveryIssue: "Reload Magnus to review the original booking and its updates." };
    }
    // Only read the schedule for a locally eligible match. A partial response
    // still permits comparison, but can never produce consent.
    let scheduleIssue: string | undefined;
    const current = JSON.parse(input.raw);
    const booking = parseCalvanaBooking(current);
    const original = details.recovery.original;
    const others = await otherAppointments(ctx, conn, booking, forms,
      original ? current : undefined, original?.elapsed).then(async (schedule) => {
      if (!schedule || (!original?.legacyRoute && !original?.elapsed)) return schedule;
      // Check the route after pagination, immediately before the final
      // invitation and event tail. Even a failed read goes through verify.
      let routeDigest: string | undefined;
      const fresh = await readHistory(ctx, conn, id, async () => {
        if (original.legacyRoute) {
          const route = await checkLegacyRoute(ctx, conn, booking);
          if ("issue" in route) scheduleIssue = route.issue;
          else routeDigest = route.digest;
        }
        return currentBooking(true);
      });
      log = fresh.log;
      input.raw = fresh.raw ?? input.raw;
      return !original.legacyRoute ? schedule : routeDigest ? { ...schedule, routeDigest } : null;
    }).catch(async (error: unknown) => {
      if (error instanceof CalvanaError && error.status === 429) {
        scheduleIssue = historyIssue("busy");
        return null;
      }
      if (error instanceof CalvanaError || error instanceof ConvexError) {
        await recheckAccess(ctx, { actor, conn, version });
        throw providerError(error);
      }
      return null;
    });
    const final = await ctx.runQuery(internal.calvana.bookingCheck.verify, { ...input, others, log, legacy: initial.legacy });
    if (final.details.cancellation || !canShow(final.details) || (final.details.recovery && final.details.recovery.key !== details.recovery.key))
      throw changed();
    if (scheduleIssue && final.details.recoveryIssue === checkSchedule) return { ...final.details, recoveryIssue: scheduleIssue };
    return final.details;
  },
});

type ReviewedResult = { imported: boolean; meetingId?: Id<"meetings">; issue?: string };
const stale = "The booking, person or deal changed. Check this booking again before importing.";

async function commitOriginal(
  ctx: MutationCtx, s: Scope, proof: OriginalProof,
  assignment: { closer?: string; program?: string },
  target: { leadId: Id<"leads">; dealId?: Id<"opportunities"> },
) {
  const { leadId, dealId } = target;
  const { tracking, events, rows } = proof;
  const creation = events[0].row;
  if (!dealId || !creation.proposal || !assignment.closer || !assignment.program) throw changed();
  // The receipt retains the proposal Magnus actually showed at the time
  // of the hold. Only the booking writer needs the newly approved mapping.
  const review = { reviewedBy: s.actor.userId, reviewedAt: Date.now(), reason: undefined };
  const approved = {
    ...creation, ...review, state: "pending" as const, proposalRosterAt: s.conn.rosterAt,
    proposal: { ...creation.proposal, afterCloser: assignment.closer, program: assignment.program, setupVersion: s.version },
  };
  await ctx.db.patch("calvanaReceipts", creation._id, review);
  let meetingId: Id<"meetings"> | undefined;
  for (const [index, step] of events.entries()) {
    const row = index ? step.row : approved;
    const obj = await ctx.db.get("calvanaObjects", tracking._id);
    if (row.state !== "pending" || !obj || obj.meetingId !== meetingId ||
        obj.applied !== (index ? events[index - 1].row.revision : -1)) throw changed();
    const result = await applySlot(ctx, s.conn, obj, row, step.event, undefined, false,
      index ? undefined : { original: true, leadId, dealId });
    if (result.ignored || result.deleted || !result.meetingId || result.leadId !== leadId ||
        (meetingId && result.meetingId !== meetingId)) throw changed();
    meetingId = result.meetingId;
    await recordApplied(ctx, obj, row, result);
  }
  if (!meetingId) throw changed();
  for (const row of rows) {
    if (row.baseline) await ctx.db.patch("calvanaReceipts", row._id, { state: "ignored", coveredBy: creation._id });
  }
  await resumeQueue(ctx, creation);
  return meetingId;
}

function sameCampaignReview(actual: Doc<"calvanaObjects">["campaignReview"], expected?: BookingTimeExclusion) {
  if (!expected) return actual === undefined;
  return actual?.kind === "excludedAtBooking" && actual.receiptId === expected.receiptId &&
    actual.bookingSetupId === expected.bookingSetupId && actual.reviewSetupId === expected.reviewSetupId &&
    actual.evidence === expected.evidence;
}

export const commitReviewed = internalMutation({
  args: { ...comparison, others: schedule, key: v.string(), log: v.optional(v.array(v.string())),
    legacy: v.optional(legacyProof) },
  handler: async (ctx, args): Promise<ReviewedResult> => {
    const { s, b, details, approval } = await readCase(ctx, args);
    const { recovery, person } = details;
    if (!approval || !recovery || recovery.key !== args.key || !person ||
        (approval.proof?.elapsed && !args.others?.elapsed)) {
      return { imported: false, issue: details.recoveryIssue ?? stale };
    }
    const target = { leadId: person.id, dealId: recovery.dealId };
    const meetingId = approval.proof
      ? await commitOriginal(ctx, s, approval.proof, approval.candidate.row, target)
      : await commitCandidate(ctx, s, args.raw, approval.candidate, target);
    const exclusion = approval.candidate.exclusion;
    if (exclusion) {
      const { campaignReview } = exclusion;
      if (!approval.proof || approval.proof.tracking.reviewedSourceDigest || approval.proof.tracking.campaignReview ||
          !recovery.original?.tracked || (campaignReview && (!recovery.original.legacyRoute ||
            campaignReview.receiptId !== approval.proof.events[0].row._id)))
        throw changed();
      await ctx.db.patch("calvanaObjects", approval.proof.tracking._id, {
        reviewedSourceDigest: exclusion.sourceDigest, ...(campaignReview ? { campaignReview } : {}),
      });
    }
    // An unexpected result must roll back even the receipt and its siblings.
    const call = await meetingFor(ctx, args.tenantId, b.id, meetingId);
    const deal = call && await ctx.db.get("opportunities", call.opportunityId);
    const obj = await objectState(ctx, args.tenantId, b.id);
    const lead = await ctx.db.get("leads", person.id);
    const closer = s.setup.hosts.find((h) => h.memberId === b.host?.id)?.userId;
    const program = s.setup.calendars.find((c) => c.calendarId === b.calendar?.id)?.programId;
    if (!call || !deal || !sameSlot(call, b) || call.assignedCloserId !== closer || call.createdAt !== b.bookedAt ||
        (approval.proof?.elapsed && (program !== null || !await needsOutcome(ctx, call, b))) ||
        call.utmParams || (approval.proof && call.attributionResolution !== "none") ||
        (call.bookingProgramId ?? null) !== program ||
        call.bookingProgramMappingStatus !== (program === null ? "direct" : "mapped") ||
        deal.tenantId !== args.tenantId || deal.leadId !== person.id || deal.assignedCloserId !== closer ||
        deal.stage !== "booked" || deal.outcome !== "open" || deal.firstMeetingId !== meetingId ||
        (target.dealId ? target.dealId !== deal._id : deal.source !== "calvana" || deal.createdAt !== b.bookedAt) ||
        lead?.tenantId !== args.tenantId || lead.disposition !== "open" ||
        (recovery.reopens && (lead.dispositionSetAt !== b.bookedAt || lead.dispositionSource !== "system")) ||
        !await verifiedCredit(ctx, call, approval.credit) ||
        obj?.meetingId !== meetingId || obj.leadId !== person.id || obj.workspaceId !== args.workspaceId ||
        (exclusion && (obj.reviewedSourceDigest !== exclusion.sourceDigest || deal.utmParams ||
          !sameCampaignReview(obj.campaignReview, exclusion.campaignReview))) ||
        (approval.proof && (obj.applied !== obj.observed || obj.observed !== approval.proof.tracking.observed)))
      throw new ConvexError({ kind: "reviewed_changed" });
    return { imported: true, meetingId };
  },
});

export const applyReviewed = action({
  args: { id: v.string(), key: v.string() },
  handler: async (ctx, { id, key }): Promise<ReviewedResult> => {
    await requireIdentity(ctx);
    if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[a-f0-9]{64}$/.test(key))
      throw new ConvexError("Check this booking before importing.");
    const { conn, actor, version } = await ctx.runQuery(internal.calvana.upcoming.source, {});
    let item: unknown;
    let others: ScheduleCheck | null = null;
    let log: string[] | undefined;
    let legacy: LegacyProof | undefined;
    let raw: string;
    try {
      const path = "/bookings/" + encodeURIComponent(id);
      item = await request(ctx, conn, path, { history: true });
      const b = parseCalvanaBooking(item);
      if (b.id !== id || b.status !== "scheduled" || !b.startAt ||
          (b.startAt <= Date.now() && (!b.endAt || b.endAt > Date.now() || b.attendance !== "conducted")))
        return { imported: false, issue: stale };
      raw = JSON.stringify(item);
      const input = { ...actor, version, approvedAt: conn.approvedAt, id, raw };
      const { details, forms, needsLog, invitation } = await ctx.runQuery(internal.calvana.bookingCheck.verify,
        { ...input, legacy: "inspect" });
      if (needsLog) {
        // Verify the approved evidence before scanning the schedule. Finish
        // with a fresh invitation and a check for events during that scan.
        const fresh = await readHistory(ctx, conn, id, async (hashes) => {
          const checked = await ctx.runQuery(internal.calvana.bookingCheck.verify, { ...input, log: hashes });
          const plan = checked.details.recovery;
          if (!plan?.original || plan.key !== key) throw new ConvexError(checked.details.recoveryIssue ?? stale);
          others = await otherAppointments(ctx, conn, b, checked.forms, item, plan.original.elapsed);
          if (!others) throw new ConvexError(checkSchedule);
          if (plan.original.legacyRoute) {
            const route = await checkLegacyRoute(ctx, conn, b);
            if ("issue" in route) throw new ConvexError(route.issue);
            others.routeDigest = route.digest;
          }
          return request(ctx, conn, path, { history: true });
        });
        if (!Array.isArray(fresh.log)) throw new ConvexError(historyIssue(fresh.log));
        if (!fresh.raw) return { imported: false, issue: stale };
        raw = fresh.raw;
        log = fresh.log;
      } else if (invitation) {
        // The schedule may span several pages. Refresh both invitations
        // afterwards and bind them to the original key in the transaction.
        others = await otherAppointments(ctx, conn, b, forms);
        if (!others) return { imported: false, issue: checkSchedule };
        const result = await ctx.runAction(internal.calvana.legacyCalendly.readCancellation, { invitation });
        if ("issue" in result) return { imported: false, issue: result.issue };
        legacy = result.proof;
        const current = await request(ctx, conn, path, { history: true });
        if (!sameInvitation(item, current)) return { imported: false, issue: stale };
        raw = JSON.stringify(current);
      } else {
        if (details.recovery?.key !== key) return { imported: false, issue: details.recoveryIssue ?? stale };
        others = await otherAppointments(ctx, conn, b, forms);
      }
      if (!others) return { imported: false, issue: checkSchedule };
    } catch (error) {
      await recheckAccess(ctx, { actor, conn, version });
      if (item === undefined && error instanceof CalvanaError && error.status === 404)
        return { imported: false, issue: "Calvana could not find this booking. Check the original invitation." };
      return { imported: false, issue: providerError(error).data };
    }
    try {
      return await ctx.runMutation(internal.calvana.bookingCheck.commitReviewed, {
        ...actor, version, approvedAt: conn.approvedAt, id, key, others, raw, log, legacy,
      });
    } catch (error) {
      if (rejectedBooking(error) || (error instanceof ConvexError &&
          (error.data === changed().data || error.data?.kind === "upcoming_rejected" || error.data?.kind === "reviewed_changed")))
        return { imported: false, issue: stale };
      throw providerError(error);
    }
  },
});

type CancellationResult = { reviewed: boolean; issue?: string };
const staleCancellation = "The cancellation, person or deal changed. Check the booking again.";

// A live conflict has no schedule copy. The same terminal evidence protects
// both paths against replays and forces any later restore back through review.
export async function recordReviewedCancellation(
  ctx: MutationCtx, proof: Omit<CancellationProof, "copy" | "digest"> & { copy?: Doc<"calvanaReceipts"> },
  reviewedBy: Id<"users">, key: string,
) {
  const { tracking, copy, events, canceledAt, terminal } = proof;
  const review = { reviewedBy, reviewedAt: Date.now() };
  const revision = tracking.observed;
  await ctx.db.patch("calvanaObjects", tracking._id, {
    reviewedThrough: revision,
    canceledBeforeImport: {
      ...review, canceledAt, revision, terminal, evidence: key,
      receipts: [...(copy ? [copy._id] : []), ...events.map(({ row }) => row._id)],
    },
  });
  for (const { row, digest } of events) {
    await ctx.db.patch("calvanaReceipts", row._id, {
      ...review, state: "ignored", reason: undefined, body: undefined,
      protectedDelivery: { kind: "reviewed", providerId: row.eventId, revision: row.revision, digest },
    });
  }
  if (copy) await ctx.db.patch("calvanaReceipts", copy._id, {
    ...review, state: "ignored", reason: undefined, coveredBy: events[0].row._id,
  });
}

// The only writes here are a reviewed prefix on the booking cursor and the
// four receipts it covers. Never advance applied, release another person's
// queue or call a meeting, deal or attribution writer.
export const commitCancellation = internalMutation({
  args: { ...comparison, others: schedule, log: v.array(v.string()), key: v.string() },
  handler: async (ctx, args): Promise<CancellationResult> => {
    const { s, details, cancellationProof: proof } = await readCase(ctx, args);
    if (!args.others?.cancellation || !proof || !details.cancellation || details.cancellation.key !== args.key)
      return { reviewed: false, issue: staleCancellation };
    await recordReviewedCancellation(ctx, proof, s.actor.userId, args.key);
    return { reviewed: true };
  },
});

export const acknowledgeCancellation = action({
  args: { id: v.string(), key: v.string() },
  handler: async (ctx, { id, key }): Promise<CancellationResult> => {
    await requireIdentity(ctx);
    if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[a-f0-9]{64}$/.test(key))
      throw new ConvexError("Check the cancellation before reviewing it.");
    const { conn, actor, version } = await ctx.runQuery(internal.calvana.upcoming.source, {});
    const read = () => request(ctx, conn, "/bookings/" + encodeURIComponent(id), { history: true });
    const scope = { ...actor, version, approvedAt: conn.approvedAt, id };
    let others: ScheduleCheck | null = null;
    let fresh;
    try {
      const item = await read();
      const b = parseCalvanaBooking(item);
      if (b.id !== id || b.status !== "cancelled") throw new ConvexError(staleCancellation);
      fresh = await readHistory(ctx, conn, id, async (log) => {
        const { details, forms } = await ctx.runQuery(internal.calvana.bookingCheck.verify, {
          ...scope, raw: JSON.stringify(item), log,
        });
        if (details.cancellation?.key !== key) throw new ConvexError(staleCancellation);
        others = await otherAppointments(ctx, conn, b, forms);
        if (!others) throw new ConvexError(checkSchedule);
        return read();
      });
      if (!Array.isArray(fresh.log)) throw new ConvexError(historyIssue(fresh.log));
      if (!fresh.raw || !others) throw new ConvexError(staleCancellation);
    } catch (error) {
      await recheckAccess(ctx, { actor, conn, version });
      return { reviewed: false, issue: providerError(error).data };
    }
    return ctx.runMutation(internal.calvana.bookingCheck.commitCancellation, {
      ...scope, key, raw: fresh.raw, log: fresh.log, others,
    });
  },
});

type LinkedResult = { applied: boolean; issue?: string };
const linkedApproval = { id: v.string(), key: v.string() };
const linkedRequest = { ...linkedApproval, joinedConsent };

// A saved decision can be read back after expiry or rollback, but only the
// exact request from the same reviewer can count as a completed retry.
function sameLinkedReview(
  audit: NonNullable<Doc<"calvanaObjects">["linkedReview"]>, userId: Id<"users">, key: string, consent?: JoinedConsent,
) {
  return audit.key === key && audit.reviewedBy === userId &&
    (audit.effect === "moveAttendance"
      ? consent?.version === "joined-v1" && audit.joined?.expiresAt === consent.expiresAt
      : !consent);
}

async function localReview(ctx: QueryCtx, id: string, { tenant, userId }: Awaited<ReturnType<typeof requireBookingAdmin>>) {
  if (tenant.status !== "active" || !/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id)) return;
  const conn = await getCalvana(ctx, tenant._id);
  if (!conn) return;
  const obj = await objectState(ctx, tenant._id, id);
  if (obj?.workspaceId !== conn.workspaceId || !obj.linkedReview) return;
  return { obj, audit: obj.linkedReview, userId };
}

// Losing the action response or the provider connection must not require
// repeating a change just to find out whether its transaction committed.
export const linkedResult = query({
  args: { id: v.string(), reviewLinkedMoves: v.optional(v.boolean()), reviewLinkedCancellations: v.optional(v.boolean()),
    reviewJoinedMoves: v.optional(joinedVersion) },
  handler: async (ctx, { id, reviewLinkedMoves, reviewLinkedCancellations, reviewJoinedMoves }) => {
    const admin = await requireBookingAdmin(ctx);
    const local = await localReview(ctx, id, admin);
    if ((!reviewJoinedMoves && local?.audit.effect === "moveAttendance") ||
        (!reviewLinkedMoves && local?.audit.effect === "move") ||
        (!reviewLinkedCancellations && local?.audit.effect === "cancelOnly")) return null;
    return local ? await linkedReadback(local.obj) ?? null : null;
  },
});

// Keep the audit check and the remaining held history in one snapshot. A
// concurrent confirmation may already have cleared the last held event.
export const linkedApprovalSource = internalQuery({
  args: { ...linkedRequest, afterRead: v.optional(v.object({
    ...connection, version: v.number(), approvedAt: v.optional(v.number()),
  })) },
  handler: async (ctx, { id, key, joinedConsent, afterRead }) => {
    const saved = await localReview(ctx, id, await requireBookingAdmin(ctx));
    if (saved && sameLinkedReview(saved.audit, saved.userId, key, joinedConsent)) return null;
    const { conn, actor, version } = await scope(ctx, afterRead);
    if (afterRead && (version !== afterRead.version || conn.approvedAt !== afterRead.approvedAt ||
        conn.rosterAt !== afterRead.rosterAt)) throw changed();
    const state = afterRead ? undefined : await linkedState(ctx, conn, id);
    return { conn, actor, version, stamp: state?.stamp, capped: state?.capped,
      sibling: await siblingSource(ctx, state) };
  },
});

export const commitLinked = internalMutation({
  args: { ...comparison, key: v.string(), log: linkedLog, sibling: v.optional(siblingProof), joinedConsent,
    contactExpiresAt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<LinkedResult> => {
    const s = await scope(ctx, args);
    const { id, key, log } = args;
    const prior = await objectState(ctx, s.conn.tenantId, id);
    if (prior?.workspaceId === s.conn.workspaceId && prior.linkedReview &&
        sameLinkedReview(prior.linkedReview, s.actor.userId, key, args.joinedConsent)) return { applied: true };
    if (args.joinedConsent && (!joinedReviewAvailable(args.joinedConsent) || log.inspection !== "joinedMove"))
      return { applied: false, issue: changedReview };
    if (s.version !== args.version || s.conn.approvedAt !== args.approvedAt || s.conn.rosterAt !== args.rosterAt) throw changed();
    const raw = JSON.parse(args.raw);
    const b = parseCalvanaBooking(raw);
    if (b.id !== id || (raw.workspace_id !== undefined && raw.workspace_id !== s.conn.workspaceId)) throw changed();
    const state = await linkedState(ctx, s.conn, id);
    if (!state) return { applied: false, issue: changedReview };
    const approved = await linkedPlan(ctx, s, state, raw, b, log, args.sibling, args.contactExpiresAt, args.joinedConsent);
    if (typeof approved === "string") return { applied: false, issue: approved };
    if (approved.plan.key !== key) return { applied: false, issue: changedReview };
    if (approved.sibling && Date.now() >= approved.sibling.expiresAt) return { applied: false, issue: expiredReview };
    if (approved.chain.contact && (!args.contactExpiresAt || Date.now() >= args.contactExpiresAt))
      return { applied: false, issue: expiredContactReview };
    await applyLinked(ctx, s, b, log, approved);
    return { applied: true };
  },
});

export const reconcileLinked = action({
  args: linkedRequest,
  handler: async (ctx, { id, key, joinedConsent }): Promise<LinkedResult> => {
    await requireIdentity(ctx);
    if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[a-f0-9]{64}$/.test(key))
      throw new ConvexError("Check the booking before confirming its changes.");
    const api = internal.calvana.bookingCheck;
    const source = await ctx.runQuery(api.linkedApprovalSource, { id, key, joinedConsent });
    if (!source) return { applied: true };
    if (joinedConsent && !joinedReviewAvailable(joinedConsent)) return { applied: false, issue: changedReview };
    const { conn, actor, version, stamp, capped } = source;
    if (!stamp || capped) return { applied: false, issue: changedReview };
    // An overlapping confirmation can commit while the provider is
    // returning an incomplete history. Check the audit before declining.
    const completed = async () => (await ctx.runQuery(api.linkedApprovalSource, {
      id, key, joinedConsent, afterRead: { ...actor, version, approvedAt: conn.approvedAt },
    })) === null;
    const fresh = await readLinkedReview(ctx, conn, id, stamp, () =>
      request(ctx, conn, "/bookings/" + encodeURIComponent(id), { history: true, maxResponseBytes: 1024 * 1024 }),
      true, source.sibling, Date.now(), true)
      .catch(async (error: unknown) => {
        if (await completed()) return null;
        throw providerError(error);
      });
    if (!fresh) return { applied: true };
    if (!fresh.raw || !fresh.log.terminal) {
      if (await completed()) return { applied: true };
      return { applied: false, issue: fresh.log.endpoint };
    }
    try {
      return await ctx.runMutation(api.commitLinked, {
        ...actor, id, key, version, approvedAt: conn.approvedAt, raw: fresh.raw, log: fresh.log, sibling: fresh.sibling,
        contactExpiresAt: fresh.contactExpiresAt, joinedConsent,
      });
    } catch (error) {
      if (await completed()) return { applied: true };
      if (error instanceof ConvexError && error.data?.kind === "linked_review_changed")
        return { applied: false, issue: changedReview };
      throw error;
    }
  },
});

// Read the copy's own decision even when Calvana is unreachable. This
// describes only the checked revisions, never subsequent activity.
export const retiredImportResult = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    if (tenant.status !== "active" || !/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
    const conn = await getCalvana(ctx, tenant._id);
    return conn ? importReadback(await savedImport(ctx, conn, id)) ?? null : null;
  },
});

const importApproval = { ...linkedApproval, qualifiedConsent };

function approvedImport(
  prior: Doc<"calvanaReceipts"> | undefined, user: Id<"users">, key: string, consent?: QualifiedConsent,
) {
  const saved = prior?.importReview;
  return prior?.reviewedBy === user && saved?.key === key && saved.qualified?.version === consent?.version &&
    saved.qualified?.expiresAt === consent?.expiresAt;
}

export const importApprovalSource = internalQuery({
  args: { ...importApproval, afterRead: v.optional(v.object({
    ...connection, version: v.number(), approvedAt: v.optional(v.number()),
  })) },
  handler: async (ctx, { id, key, qualifiedConsent, afterRead }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const current = await getCalvana(ctx, tenant._id);
    const prior = current && tenant.status === "active" && await savedImport(ctx, current, id);
    if (prior && approvedImport(prior, userId, key, qualifiedConsent)) return null;
    const { conn, actor, version } = await scope(ctx, afterRead);
    if (afterRead && (version !== afterRead.version || conn.approvedAt !== afterRead.approvedAt ||
        conn.rosterAt !== afterRead.rosterAt)) throw changed();
    const state = afterRead ? undefined : await heldImportState(ctx, conn, id);
    return { conn, actor, version, stamp: !state?.capped ? state?.stamp : undefined };
  },
});

export const commitImportReview = internalMutation({
  args: { ...comparison, key: v.string(), qualifiedConsent, log: linkedLog, expiresAt: v.number() },
  handler: async (ctx, args): Promise<LinkedResult> => {
    const { id, key, log, expiresAt } = args;
    const { s, b, details } = await readCase(ctx, { ...args, log: undefined });
    const prior = await savedImport(ctx, s.conn, id);
    if (approvedImport(prior, s.actor.userId, key, args.qualifiedConsent)) return { applied: true };
    if (!details.linked || details.warnings.length || details.cancellation || details.recovery || Date.now() >= expiresAt)
      return { applied: false, issue: changedReview };
    const { copy, plan, check, creation } = await checkImport(ctx, s, b, JSON.parse(args.raw), log, true, args.qualifiedConsent);
    if (!copy || !plan || !creation) return { applied: false, issue: check.message };
    const reviewedAt = Date.now();
    if (plan.key !== key || reviewedAt >= expiresAt || !!plan.qualified !== !!args.qualifiedConsent ||
        (plan.qualified && !qualifiedReviewAvailable(plan.qualified))) return { applied: false, issue: changedReview };
    await ctx.db.patch("calvanaReceipts", copy._id, {
      state: "ignored", reason: undefined, coveredBy: creation,
      importReview: plan, reviewedAt, reviewedBy: s.actor.userId,
    });
    return { applied: true };
  },
});

export const retireImport = action({
  args: importApproval,
  handler: async (ctx, approval): Promise<LinkedResult> => {
    const { id, key, qualifiedConsent } = approval;
    await requireIdentity(ctx);
    if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[a-f0-9]{64}$/.test(key))
      throw new ConvexError("Check the booking before resolving the proposal.");
    const api = internal.calvana.bookingCheck;
    const source = await ctx.runQuery(api.importApprovalSource, approval);
    if (!source) return { applied: true };
    if (qualifiedConsent && !qualifiedReviewAvailable(qualifiedConsent)) return { applied: false, issue: changedReview };
    const { conn, actor, version, stamp } = source;
    if (!stamp) return { applied: false, issue: changedReview };
    const afterRead = { ...actor, version, approvedAt: conn.approvedAt };
    const completed = async () => (await ctx.runQuery(api.importApprovalSource, { ...approval, afterRead })) === null;
    const expiresAt = Date.now() + 60_000;
    const fresh = await readLinkedHistory(ctx, conn, id, stamp, () =>
      request(ctx, conn, "/bookings/" + encodeURIComponent(id), { history: true, maxResponseBytes: 768 * 1024 }),
      true, expiresAt).catch(async (error: unknown) => {
      if (await completed()) return null;
      throw providerError(error);
    });
    if (!fresh) return { applied: true };
    if (!fresh.raw || !fresh.log.terminal) {
      if (await completed()) return { applied: true };
      return { applied: false, issue: fresh.log.endpoint };
    }
    try {
      return await ctx.runMutation(api.commitImportReview, {
        ...afterRead, ...approval, raw: fresh.raw, log: fresh.log, expiresAt,
      });
    } catch (error) {
      if (await completed()) return { applied: true };
      throw error;
    }
  },
});
