import { ConvexError } from "convex/values";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc } from "../_generated/dataModel";
import { env, type MutationCtx, type QueryCtx } from "../_generated/server";
import { meetingAttendanceDisplay } from "../../lib/status-config";
import { fitsOutcomeQueue, inOutcomeQueue } from "../closer/dashboard";
import { inspectBookingIdentity, isPlaceholderPollutedLead } from "../leads/identityResolution";
import { isInternalUtm } from "../lib/attribution/resolveAttribution";
import { currentSlot, hasOtherScheduledCall, hasPayment, hasPendingWork, invitationCurrent } from "../lib/bookingSlots";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { sha256Hex } from "../lib/secretBox";
import { systemLossReasonOf } from "../opportunities/stages";
import { open } from "./api";
import { applySlot, cancellationClosesDeal } from "./apply";
import { bookingFieldIssue, fingerprint, retention } from "./bookingHistory";
import { bookingInputs, evidence, safeTags } from "./bookings";
import { bookingFields, canonical, deliveryDigest, predatesImport } from "./cancellation";
import { parseCalvanaEvent, type CalvanaBooking, type CalvanaEvent } from "./events";
import { recordApplied } from "./inbox";
import { contactEvidence, contactFormDigest, contactFormIssue, contactIdentifiers, outstandingContactRequest } from "./linkedContact";
import { contactHistory, contactTransitionIssue, inspectedStep, savedSlot, transitionIssue, type LinkedLog, type LinkedState } from "./linkedHistory";
import { keptSibling, meetingCredit, verifiedSibling, type SiblingProof } from "./linkedSibling";
import { inspectJoinedMoves, reviewedMoves, verifyReplacement, sameMovedDeal, type Replacement } from "./linkedMoves";
import { retireMatchingCopy, sameSlot, snapshotHash } from "./sync";
import { importProposalMatches, inspectMoveImport, transferImportMessage } from "./transferImports";
import type { scope } from "./upcoming";

type Scope = Awaited<ReturnType<typeof scope>>;
type Receipt = Doc<"calvanaReceipts">;
type RealEvent = Extract<CalvanaEvent, { kind: "booking" }>;
type Audit = NonNullable<Doc<"calvanaObjects">["linkedReview"]>;
type Effect = Audit["effect"];
export type JoinedConsent = { version: "joined-v1"; expiresAt: number };
type JoinedTimes = NonNullable<Audit["joined"]>["times"];

export function joinedReviewAvailable(consent: JoinedConsent) {
  const now = Date.now();
  return env.CALVANA_JOINED_MOVE_REVIEW_DISABLED !== "1" && consent.version === "joined-v1" &&
    Number.isSafeInteger(consent.expiresAt) && now < consent.expiresAt && consent.expiresAt <= now + 120_000;
}

export type LinkedPlan = {
  joined?: JoinedTimes;
  joinedConsent?: JoinedConsent;
  key: string; anchor: number; through: number; effect: Effect; at: number; decisions: string[];
  siblingAt?: number;
  moves?: { from: number; to: number; hostChanged: boolean }[];
};
export const changedReview = "The call, booking history or setup changed. Check the booking again.";
export const expiredContactReview = "The cancellation check expired. Check this booking again.";
const checkCopy = "Verify the original import, its approved schedule copy and the held changes.";
const checkChain = "The retained receipts and Calvana history do not establish one complete sequence.";
const checkDeal = "Check the meeting, open deal, closer, payments and pending work before applying changes.";
const checkRecords = "Verify the original person, form answers and credit on this call.";
const checkLimit = "This call has too much history to verify in one check.";
const failed = "Processing failed. Check the connection and retry.";
const digest = (value: unknown) => sha256Hex(canonical(value));

export async function linkedReadback(obj: Doc<"calvanaObjects"> | null, current?: unknown) {
  const audit = obj?.linkedReview;
  if (!audit) return;
  const { anchor, through, effect, reviewedAt } = audit;
  return {
    anchor, through, effect, reviewedAt,
    ...(effect === "cancelOnly" ? { siblingAt: audit.siblingAt } : {}),
    ...(effect === "moveAttendance" ? { joined: audit.joined?.times } : {}),
    changed: !currentSlot(obj) || obj.applied !== through || obj.meetingId !== audit.final ||
      (current !== undefined && await digest(bookingFields(current)) !== audit.terminal),
  };
}

// Approval and completion both need enough room for the lifecycle hooks,
// queue read, postconditions and the audit. Reject before committing a subset.
export async function hasRoom(ctx: QueryCtx) {
  const m = await ctx.meta.getTransactionMetrics();
  return m.bytesRead.remaining >= 4 * 1024 * 1024 && m.documentsRead.remaining >= 1000 &&
    m.databaseQueries.remaining >= 350 && m.bytesWritten.remaining >= 1024 * 1024 &&
    m.documentsWritten.remaining >= 100 && m.functionsScheduled.remaining >= 10;
}

function matchesProposal(s: Scope, row: Receipt, b: CalvanaBooking) {
  const p = row.proposal;
  const { catalog } = s.conn;
  return row.baseline && row.type === "booking.snapshot" && row.revision === -1 &&
    !!row.bindingHash && !row.coveredBy && !row.waitingFor && !!p &&
    p.after === b.startAt && p.status === b.status && p.attendance === b.attendance &&
    p.afterHost === catalog.members.find((member) => member.id === b.host?.id)?.name &&
    p.calendar === catalog.calendars.find((calendar) => calendar.id === b.calendar?.id)?.name &&
    p.form === catalog.forms.find((form) => form.id === b.form?.id)?.name;
}

function disposition(type: RealEvent["type"], keepOther: boolean) {
  switch (type) {
    case "booking.updated": return "Video setup already in the approved copy.";
    case "booking.confirmed": return "Confirmation already in the approved copy.";
    case "booking.cancelled": return keepOther
      ? "Cancel only this call. Keep the other appointment and leave the deal open."
      : "Apply the cancellation and close the deal as lost.";
    case "booking.rescheduled": return "Move the call and keep the previous slot in its history.";
    case "booking.host_joined": return "Record the host’s join as provider evidence.";
    case "booking.prospect_joined": return "Record the prospect’s join as provider evidence.";
    case "booking.outcome_recorded": return "Keep Calvana attendance separate from the closer’s result.";
    default: return "Check the event history.";
  }
}

type Step = { row: Receipt; event: RealEvent; delivery: string };
const realEvent = (r: Receipt) => !r.baseline && r.protectedDelivery?.kind !== "alias";
type Chain = {
  copy: Receipt; retired?: Receipt; steps: Step[]; anchor: number; through: number;
  effect: Effect; terminal: string; decisions: string[]; at: number; contact: boolean; importedMove: boolean; joined: boolean;
};

// The approved copy already contains the prospect's move. Only the three
// attendance events may be applied, with no separate proposal to retire.
function importedMoveAttendance(
  state: LinkedState, prefix: Step[], suffix: Step[], fields: Record<string, unknown>,
) {
  const { meeting, baselineAt, obj } = state;
  const [, confirmation, move] = prefix;
  const [host, prospect, outcome] = suffix;
  if (obj.driftReceiptId || state.rows.some((r) => r.baseline && r.state === "held") ||
      [...prefix.slice(1), ...suffix].some(({ row }) => row.state !== "pending") ||
      confirmation.event.type !== "booking.confirmed" || !confirmation.event.booking.confirmation?.confirmed ||
      move.event.type !== "booking.rescheduled" || move.event.actor?.type !== "prospect" ||
      move.event.timestamp >= baselineAt || move.event.booking.confirmation?.confirmed !== false ||
      confirmation.event.booking.host?.id !== meeting.calvanaHostId) return false;
  const recorded = outcome.event.booking.outcome?.recordedAt;
  if (!recorded || host.event.timestamp <= baselineAt || prospect.event.timestamp > recorded) return false;

  // The full-field transitions preserve the raw source from creation through
  // the terminal read. The schedule copy alone cannot establish attribution.
  const tags = safeTags(outcome.event.booking);
  return !!tags?.utm_source && !!tags.utm_medium && !!tags.utm_campaign && Object.keys(tags).length === 3 &&
    !isInternalUtm(tags) && canonical(fields.url_params) === canonical(tags) &&
    fields.setter === null && fields.channel === null && fields.booked_by === null;
}

async function reviewedChain(
  ctx: QueryCtx, s: Scope, state: LinkedState, b: CalvanaBooking, raw: unknown, log: LinkedLog, keepOther: boolean,
): Promise<Chain | string> {
  const { obj, meeting: m, rows, baselineAt } = state;
  const { events, terminal, inspection } = log;
  const joined = inspection === "joinedMove" || inspection === "blockedMove";
  let moveIssue: string | undefined;
  const tagged = inspection === "taggedCancellation";
  if (inspection && (keepOther || tagged !== !!log.contactForm || !terminal || obj.driftReceiptId ||
      obj.transferReceiptId || obj.transferThrough !== undefined || obj.transferAttempt ||
      obj.spam || obj.recoveryAt || m.status !== "scheduled")) return checkCopy;
  if (state.stamp !== log.stamp) return changedReview;
  if (state.capped) return checkLimit;
  if (!events || (terminal ?? log.elapsedTransfer) !== await digest(bookingFields(raw))) return checkChain;
  if (obj.linkedConflict || obj.canceledBeforeImport || obj.linkedReview || obj.reviewedThrough !== undefined ||
      obj.deleted || obj.cancellationReviewId || obj.reviewedSourceDigest || obj.campaignReview ||
      obj.lastType !== "booking.created" || obj.leadId !== state.lead._id ||
      obj.prospectId !== m.calvanaProspectId || obj.formId !== m.calvanaFormId ||
      state.original?._id !== m._id || m.rescheduledFromMeetingId || baselineAt >= m.scheduledAt) return checkCopy;
  const copies = rows.filter((r) => r.baseline);
  const real = rows.filter(realEvent);
  const applied = copies.filter((r) => r.state === "applied");
  const [copy] = applied;
  if (applied.length !== 1 || !copy.reviewedAt || !copy.reviewedBy || copy.proposal?.requiresOwner !== false ||
      copy.proposal.fromId || copy.meetingId !== m._id || copy.receivedAt > copy.reviewedAt ||
      copy.reviewedAt > baselineAt || rows.some((r) => r.waitingFor ||
        (r.protectedDelivery && r.protectedDelivery.kind !== "alias")) ||
      copies.some((r) => r.state === "pending" || (r.coveredBy && !copies.some((c) => c._id === r.coveredBy))))
    return checkCopy;
  if (events.length !== real.length || events.length < 3 || events.length > 12 ||
      obj.applied !== events[0].revision || obj.observed !== events.at(-1)!.revision ||
      obj.lastEventAt !== events[0].occurredAt || new Set(events.map((e) => e.id)).size !== events.length)
    return checkChain;
  // The stamp includes every delivery. An alias has no action of its own
  // and must point directly to the exact event verified below.
  for (const alias of rows) {
    const proof = alias.protectedDelivery;
    if (proof?.kind !== "alias") continue;
    const index = real.findIndex((r) => r._id === alias.coveredBy);
    const source = real[index];
    if (!source || alias.baseline || alias.type !== "booking.replay" || alias.state !== "ignored" ||
        alias.body || alias.proposal || alias.meetingId || alias.reviewedBy || alias.reviewedAt ||
        alias.tenantId !== obj.tenantId || alias.workspaceId !== obj.workspaceId || alias.subjectId !== obj.subjectId ||
        alias.eventId !== proof.providerId || alias.eventId === source.eventId || alias.occurredAt !== source.occurredAt ||
        alias.revision !== source.revision || proof.revision !== source.revision ||
        proof.digest !== events[index].review?.delivery) return checkChain;
  }
  // A join after the read can repeat the same booking fields verbatim.
  const match = events.filter((e) => e.at <= copy.receivedAt && e.snapshot === copy.snapshotHash);
  if (match.length !== 1 || match[0].slot !== await savedSlot(m) || match[0].at > copy.receivedAt)
    return checkCopy;
  const anchor = match[0].revision;
  if (inspection) {
    if (events.length !== (joined ? 8 : contactHistory.length) ||
        events[joined ? 1 : 3].revision !== anchor) return checkCopy;
    if (joined) {
      const issue = await inspectMoveImport(ctx, s.conn, state, events);
      if (issue) return issue;
    } else if (copies.some(c => c._id !== copy._id && (c.state !== "ignored" || c.coveredBy !== copy._id ||
        c.reviewedBy || c.reviewedAt !== undefined || c.meetingId || c.body))) return checkCopy;
  }
  const contact = log.contactForm !== undefined;
  if (contact && (keepOther || (!tagged && copies.length !== 1) || events.length !== contactHistory.length ||
      events.some((e, i) => e.type !== contactHistory[i]) || events[3].revision !== anchor ||
      log.contactForm !== await contactFormDigest(s.conn, b))) return changedReview;
  const steps: Step[] = [];
  const decisions = ["Revision " + obj.applied + " · Keep the original call. Only the creation details remain in Magnus."];
  if (tagged) decisions.push("The Instagram answer repeats the email with different capitalization. The campaign tags will not change booking credit.");
  else if (contact) decisions.push("The form repeats the contact email. No Instagram match was used. Contact details will stay the same.");
  let prior: Parameters<typeof transitionIssue>[4];
  for (const [i, row] of real.entries()) {
    const f = events[i];
    if (!f.review || f.id !== row.eventId || f.type !== row.type || f.occurredAt !== row.occurredAt ||
        f.revision !== row.revision || f.revision !== obj.applied + i || f.at < Date.now() - retention ||
        f.at > Date.now() || (i && f.at < events[i - 1].at) || (f.revision <= anchor) !== (f.at <= baselineAt) ||
        row.proposal || row.coveredBy || row.reviewedBy || row.reviewedAt !== undefined ||
        row.receivedAt < baselineAt || row.fromLog === undefined) return checkChain;
    if (inspection && (row.transferCheck || row.transferAudit || row.importReview ||
        (row.replayedDigest && row.replayedDigest !== f.review.delivery))) return checkChain;
    if (!inspection && f.review.issue) {
      // A host transfer has its own verifier. Only describe the original
      // import after matching every preceding receipt and retained body.
      if (f.type === "booking.host_changed") {
        const message = await transferImportMessage(ctx, s.conn, state, log, i);
        if (message) return message;
      }
      return "Revision " + row.revision + " · " + f.review.issue;
    }
    if (!i) {
      if (row.type !== "booking.created" || row.state !== "ignored" || row.body ||
          row.meetingId !== m._id || (row.replayedDigest && row.replayedDigest !== f.review.delivery)) return checkChain;
      continue;
    }
    const processingFailed = row.state === "held" && row.reason === failed && (row.attempts ?? 0) >= 4;
    if (inspection && i > 1 && row.state !== "pending" &&
        (joined || i !== events.length - 1 || !processingFailed)) return checkChain;
    if (!row.body || row.meetingId || (i === 1
      ? row.state !== "held" || row.reason !== predatesImport || row.type !== "booking.updated"
      : !processingFailed && row.state !== "pending")) return checkChain;
    try {
      const item = JSON.parse(await open(s.conn, "event:" + row.eventId, row.body));
      const event = parseCalvanaEvent(item);
      const { hash, fields, previous } = await fingerprint(item);
      if (event.kind !== "booking" || event.test || event.subjectId !== obj.subjectId ||
          event.workspaceId !== obj.workspaceId || event.timestamp !== f.at || hash !== f.hash ||
          event.id !== row.eventId || event.type !== row.type || event.revision !== row.revision ||
          (event.actor?.memberId && !s.conn.catalog.members.some((m) => m.id === event.actor?.memberId)) ||
          await deliveryDigest(item) !== f.review.delivery || await snapshotHash(event.booking) !== f.snapshot)
        return checkChain;
      const question = s.setup.forms.find((form) => form.formId === event.booking.form?.id)?.handleQuestion;
      // The first transition was verified against the provider creation in
      // the action. Here its exact second envelope must match our own seal.
      if (inspection) {
        const step = inspectedStep(s.conn, joined ? "joinedMove" : "taggedCancellation",
          i, event, item.actor, fields, previous, prior, events[i - 1].at);
        if (!step) return checkChain;
        if (step.issue) moveIssue ??= "Revision " + row.revision + " · " + step.issue;
      } else if ((contact ? contactTransitionIssue(s.conn, i, event, item.actor, fields, prior) :
          bookingFieldIssue(fields, event.booking, question)) ||
          (prior && transitionIssue(event, item.actor, fields, previous, prior))) return checkChain;
      prior = { fields, event, complete: true };
      steps.push({ row, event, delivery: f.review.delivery });
      const label = processingFailed ? "Earlier processing failed" : row.state === "pending" ? "Waiting" : "Held";
      const action = event.type === "booking.rescheduled" && row.revision <= anchor
        ? "Move already in the approved copy. Keep the existing call time."
        : event.type === "booking.confirmed" && row.revision < anchor
          ? "The later move reset this confirmation." : disposition(event.type, keepOther);
      decisions.push("Revision " + row.revision + " · " + label + " · " + action);
    } catch {
      return checkChain;
    }
  }
  // A clock-only difference is for the transfer message above. It can
  // never authorize a reconciliation plan.
  if (!terminal) return checkChain;
  const prefix = steps.filter((step) => step.row.revision <= anchor);
  const original = prefix.at(-1)?.event.booking;
  const importedMove = !contact && prefix.length === 3;
  if (inspection) {
    if (!original || !prior || canonical(prior.fields) !== canonical(bookingFields(raw)) ||
        copy.occurredAt !== events[0].occurredAt || !copy.bindingHash || !copy.snapshotHash ||
        copy.eventId !== `snapshot:${obj.subjectId}:${copy.snapshotHash}:${copy.bindingHash}`) return checkCopy;
    if (inspection === "blockedMove") return moveIssue ?? checkChain;
    if (moveIssue) return checkChain;
    if (!joined) {
      const recorded = b.outcome?.recordedAt;
      const { catalog } = s.conn;
      const hostName = catalog.members.find(h => h.id === m.calvanaHostId)?.name;
      const calendar = catalog.calendars.find(c => c.id === m.calvanaCalendarId)?.name;
      const form = catalog.forms.find(f => f.id === m.calvanaFormId)?.name;
      if (!hostName || !calendar || !form || !importProposalMatches(copy, m.scheduledAt, hostName, calendar, form) ||
          !sameSlot(m, original) || !m.calvanaConfirmed || !original.confirmation?.confirmed ||
          !recorded || recorded <= baselineAt || !b.updatedAt || recorded > b.updatedAt ||
          prior.event.timestamp >= m.scheduledAt) return checkCopy;
    }
    const tags = safeTags(b);
    if (prior.fields.setter !== null || prior.fields.channel !== null || prior.fields.booked_by !== null ||
        canonical(prior.fields.url_params) !== canonical(tags ?? {}) ||
        (tags && (!tags.utm_source || !tags.utm_medium || !tags.utm_campaign ||
          Object.keys(tags).length !== 3 || isInternalUtm(tags))))
      return "Verify the original booking source and campaign before reviewing the moves.";
  }
  const ordinary = prefix.length === 1 || (prefix.length === 2 && prefix[1].row.type === "booking.confirmed");
  if (!original || (contact ? prefix.length !== 3 : !ordinary && !importedMove) ||
      (!joined && !matchesProposal(s, copy, original)) || !sameSlot(m, original) || original.timezone !== m.calvanaTimeZone ||
      m.calvanaConfirmed !== original.confirmation?.confirmed || m.calvanaFree !== original.free ||
      m.calvanaEvidence?.attendance !== original.attendance || m.calvanaEvidence?.outcome ||
      m.calvanaEvidence?.outcomeRecordedAt || m.calvanaEvidence?.outcomeRecordedBy) return checkCopy;
  const suffix = steps.slice(prefix.length);
  const sequence = suffix.map((step) => step.row.type).join(",");
  const absent = ordinary && sequence === "booking.host_joined,booking.outcome_recorded" &&
    b.attendance === "no_show_prospect" && b.outcome?.status === b.attendance;
  const effect = joined ? "move" : sequence === "booking.cancelled" ? "cancel" :
    sequence === "booking.rescheduled" ||
      sequence === "booking.rescheduled,booking.host_joined,booking.rescheduled" ? "move" :
    absent || sequence === "booking.host_joined,booking.prospect_joined,booking.outcome_recorded" ? "attendance" : undefined;
  if (!effect || !prior || canonical(prior.fields) !== canonical(bookingFields(raw))) return checkChain;
  if (importedMove && (keepOther || effect !== "attendance" || !importedMoveAttendance(state, prefix, suffix, prior.fields)))
    return checkCopy;
  if (contact) {
    const recorded = b.outcome?.recordedAt;
    if (effect !== "cancel" || !recorded || recorded <= baselineAt || !b.updatedAt ||
        recorded > b.updatedAt || b.updatedAt > prior.event.timestamp || prior.event.timestamp >= m.scheduledAt)
      return "Verify that Calvana recorded the cancellation after import and before the scheduled start.";
    if (contactFormIssue(s.conn, prior.fields, b, tagged)) return checkRecords;
  }
  const extra = copies.filter((r) => r.state === "held");
  const retired = extra[0];
  if (extra.length > 1 || retired?._id !== obj.driftReceiptId) return checkCopy;
  if (effect === "move") {
    // Keep the three reviewed histories distinct. A valid time delta on
    // its own cannot approve a different actor or an unrelated proposal.
    const actor = suffix[0].event.actor;
    const unconfirmed = prefix.length === 1 && !original.bookedById && original.confirmation?.confirmed === false;
    const memberMove = unconfirmed && suffix.length === 1 && retired && actor?.type === "member" &&
      actor.memberId !== m.calvanaHostId;
    const hostMoves = unconfirmed && suffix.length === (joined ? 6 : 3) && !retired && actor?.memberId === m.calvanaHostId;
    const prospectMove = prefix.length === 2 && original.bookedById && original.bookedById !== m.calvanaHostId &&
      suffix.length === 1 && !retired && actor?.type === "prospect" && b.host?.id !== m.calvanaHostId;
    if (!memberMove && !hostMoves && !prospectMove)
      return "Review the move history, who changed the call and any separate schedule proposal.";
  }
  if (retired) {
    if (!retired.proposal?.requiresOwner || retired.proposal.fromId !== m._id ||
        retired.proposal.before !== m.scheduledAt || retired.reviewedBy || retired.reviewedAt || retired.meetingId ||
        retired.proposal.beforeHost !== s.conn.catalog.members.find((h) => h.id === m.calvanaHostId)?.name ||
        retired.snapshotHash !== events.at(-1)!.snapshot || !matchesProposal(s, retired, b)) return checkCopy;
    decisions.push("The separate owner review copy will be retired only after the call matches Calvana.");
  }
  const at = effect === "attendance" ? b.outcome?.recordedAt : prior.event.timestamp;
  if (!at) return checkChain;
  return { copy, retired, steps, anchor, through: obj.observed, effect, terminal, decisions, at, contact, importedMove, joined };
}

async function records(
  ctx: QueryCtx, state: LinkedState, replacements: Replacement[] = [], sibling?: Doc<"meetings">,
  checkMeetingCredit = false,
) {
  const { meeting: m, deal } = state;
  const room = createLiveReadState(ctx);
  const credit = await readLiveQueryRows(ctx.db.query("dealAttributions")
    .withIndex("by_tenantId_and_opportunityId_and_role", (q) =>
      q.eq("tenantId", deal.tenantId).eq("opportunityId", deal._id)), 32, room);
  const answers = await readLiveQueryRows(ctx.db.query("meetingFormResponses")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", m._id)), 50, room);
  if (credit.capped || answers.capped) return;
  if (checkMeetingCredit) {
    for (const id of [m._id, ...replacements.map((slot) => slot.id)]) {
      const call = await ctx.db.get("meetings", id);
      if (!call || call.opportunityId !== deal._id || call.assignedCloserId !== m.assignedCloserId ||
          !await meetingCredit(ctx, call, credit.rows)) return;
    }
  }
  const original = credit.rows.filter((r) => !replacements.some((m) => m.id === r.meetingId));
  for (const { id, move } of replacements) {
    const rows = credit.rows.filter((r) => r.meetingId === id);
    const [row] = rows;
    if (rows.length !== 1 || row.role !== "closer" || row.source.kind !== "booking_closer" ||
        row.source.userId !== move.closerId || row.teamMemberId !== move.teamMemberId ||
        row.attributedAt !== move.at || row.meetingScheduledAt !== move.to) return;
  }
  const primary = sibling ? original.filter((r) => r.meetingId !== sibling._id) : original;
  const closers = primary.filter((r) => r.role === "closer");
  if (closers.length !== 1 || closers[0].meetingId !== m._id || closers[0].source.kind !== "booking_closer" ||
      closers[0].source.userId !== m.assignedCloserId || primary.some((r) => r.role !== "closer" &&
        (r.meetingId || (r.role !== "setter" && r.role !== "lead_gen"))) ||
      answers.rows.some((r) => r.tenantId !== deal.tenantId || r.leadId !== deal.leadId || r.opportunityId !== deal._id))
    return;
  return { credit: original, answers: answers.rows };
}

async function commandGuard(ctx: QueryCtx, state: LinkedState) {
  const { tenantId, subjectId } = state.obj;
  const room = createLiveReadState(ctx);
  const commands = await readLiveQueryRows(ctx.db.query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("providerBookingId", subjectId)), 50, room);
  if (commands.capped || commands.rows.some((c) => c.state !== "failed")) return;
  for (const state of ["sending", "uncertain"] as const) {
    const pending = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_provider_and_state_and_updatedAt", (q) =>
        q.eq("tenantId", tenantId).eq("provider", "calvana").eq("state", state)), 50, room);
    if (pending.capped || pending.rows.some((c) => !c.providerBookingId)) return;
  }
  return commands.rows;
}

function profile(lead: Doc<"leads">) {
  return [lead._id, lead.tenantId, lead.fullName, lead.email, lead.phone, lead.customFields, lead.customFieldLabels];
}

export async function verifiedMapping(ctx: QueryCtx, s: Scope, m: Doc<"meetings">) {
  const { tenantId } = s.conn;
  const host = s.conn.catalog.members.find((r) => r.id === m.calvanaHostId);
  const calendar = s.conn.catalog.calendars.find((r) => r.id === m.calvanaCalendarId);
  const mapped = s.setup.calendars.filter((r) => r.calendarId === m.calvanaCalendarId);
  const assigned = s.setup.hosts.filter((r) => r.memberId === m.calvanaHostId);
  const closer = await ctx.db.get("users", m.assignedCloserId);
  const program = m.bookingProgramId && await ctx.db.get("tenantPrograms", m.bookingProgramId);
  if (!calendar?.active || !host?.active || !host.takesCalls || !calendar.hosts.includes(host.id) ||
      mapped.length !== 1 || assigned.length !== 1 || assigned[0].userId !== m.assignedCloserId ||
      closer?.tenantId !== tenantId || !closer.isActive || closer.deletedAt || closer.invitationStatus === "pending" ||
      closer.role !== "closer" || (mapped[0].programId === null
        ? m.bookingProgramMappingStatus !== "direct" || m.bookingProgramId || calendar.hosts.length !== 1
        : m.bookingProgramMappingStatus !== "mapped" || !program || program.tenantId !== tenantId ||
          program.archivedAt || mapped[0].programId !== program._id))
    return;
  return { host, calendar, program, closer };
}

async function directContacts(
  ctx: QueryCtx, state: LinkedState, identity: Awaited<ReturnType<typeof bookingInputs>>["identity"],
) {
  const { lead, meeting } = state;
  const email = identity.email;
  const phone = identity.phone;
  if (!email || isPlaceholderEmail(email) || !phone || !lead.email || !lead.phone ||
      normalizeEmail(lead.email) !== email || normalizePhone(lead.phone) !== phone ||
      await isPlaceholderPollutedLead(ctx, lead._id)) return;
  const handle = identity.socialHandle && normalizeInstagramHandle(identity.socialHandle.rawValue);
  if (identity.socialHandle && !handle) return;
  const identifiers = [];
  // Email and phone must each identify this person. A handle saved by
  // this same import can only corroborate the stored answers.
  for (const [type, value] of [["email", email], ["phone", phone], ["instagram", handle]] as const) {
    if (!value) continue;
    const [owner, duplicate] = await ctx.db.query("leadIdentifiers")
      .withIndex("by_tenantId_and_type_and_value", q =>
        q.eq("tenantId", lead.tenantId).eq("type", type).eq("value", value)).take(2);
    if (!owner || duplicate || owner.leadId !== lead._id ||
        (type !== "instagram" && owner.confidence !== "verified") ||
        (owner.sourceMeetingId && owner.sourceMeetingId !== meeting._id)) return;
    identifiers.push(owner);
  }
  return identifiers;
}

async function verifyLocal(
  ctx: QueryCtx, s: Scope, state: LinkedState, b: CalvanaBooking, chain: Chain, proof?: SiblingProof,
) {
  const { effect } = chain;
  const { meeting: m, deal, lead } = state;
  const { tenantId, workspaceId } = s.conn;
  const byBooking = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId", (q) =>
    q.eq("tenantId", tenantId).eq("calvanaBookingId", b.id)).take(2);
  const calls = await ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt", (q) =>
    q.eq("opportunityId", deal._id)).take(proof ? 3 : 2);
  const other = proof && effect === "cancel" && calls.length === 2 && calls[0]._id === m._id ? calls[1] : undefined;
  if (proof && !other) return changedReview;
  if (!other && calls.length !== 1)
    return "This deal has another call. Review the appointments together before changing the deal.";
  if (byBooking.length !== 1 || byBooking[0]._id !== m._id || deal.firstMeetingId !== m._id ||
      m.status !== "scheduled" || m.heldMarkedAt || m.canceledAt || m.noShowMarkedAt ||
      m.reassignedFromCloserId || m.callProgram || m.soldProgramId || m.calvanaCancellationLoss ||
      deal.stage !== "booked" || deal.outcome !== "open" || deal.assignedCloserId !== m.assignedCloserId ||
      deal.paymentReceivedAt || deal.soldProgramId || deal.potentialDuplicateLeadId || lead.status === "merged")
    return checkDeal;
  const blockers = {
    settled: await hasPayment(ctx, deal._id), siblings: await hasOtherScheduledCall(ctx, m),
    tasks: await hasPendingWork(ctx, deal._id),
  };
  if (effect === "cancel" || effect === "move") {
    if (effect === "move" && (blockers.settled || blockers.siblings || blockers.tasks)) return checkDeal;
    if (effect === "cancel") {
      const closes = await cancellationClosesDeal(ctx, m, deal, blockers);
      // Only the proven second appointment may prevent the ordinary loss.
      // The actual writer always derives siblings from the current meetings.
      if (other ? !blockers.siblings || closes ||
        !await cancellationClosesDeal(ctx, m, deal, { ...blockers, siblings: false }) : !closes)
        return "The cancellation needs a separate deal decision. Check payments, other calls and tasks.";
    }
    if (m.fathomLink || await ctx.db.query("callRecordings").withIndex("by_meetingId", (q) =>
      q.eq("meetingId", m._id)).first()) return "Check the recording attached to this call before changing it.";
  } else if (blockers.settled || blockers.siblings || blockers.tasks || !await inOutcomeQueue(ctx, m)) {
    return "Verify this call is still waiting for a result in the assigned closer’s queue.";
  }
  const commands = await commandGuard(ctx, state);
  if (!commands) return "Resolve the outstanding Calvana request before applying these changes.";
  const mapping = await verifiedMapping(ctx, s, m);
  if (!mapping || (effect !== "cancel" && s.conn.rosterPending?.calendarIds.includes(mapping.calendar.id)))
    return "Check the original calendar, approved program and active mapped closer.";
  const { host, calendar, closer, program } = mapping;
  const route = s.setup.forms.find((f) => f.formId === b.form?.id);
  if ((b.form && !route) || m.utmParams || m.utmTruncated || m.attributionResolution !== "none") return checkRecords;
  const prospect = b.prospect && await ctx.db.query("calvanaObjects")
    .withIndex("by_tenantId_and_subjectId", (q) => q.eq("tenantId", tenantId).eq("subjectId", b.prospect!.id)).unique();
  if (prospect && (prospect.workspaceId !== workspaceId || prospect.deleted || prospect.spam ||
      ((other || chain.contact || chain.importedMove || chain.joined) && prospect.observed !== prospect.applied) ||
      (chain.joined && (prospect.recoveryAt || prospect.linkedConflict)) ||
      (prospect.leadId && prospect.leadId !== lead._id))) return checkRecords;
  const saved = await records(ctx, state, [], other);
  if (!saved) return checkRecords;
  if (chain.joined && (saved.credit.length !== 1 || deal.utmParams || deal.qualifiedBy ||
      !await meetingCredit(ctx, m, saved.credit)))
    return "Verify the original call’s booking credit before reviewing the moves.";
  const contact = chain.contact ? await contactEvidence(ctx, s.conn, state, b) : undefined;
  if (typeof contact === "string") return contact;
  if (contact && (saved.credit.length !== 1 || !await meetingCredit(ctx, m, saved.credit))) return checkRecords;
  const sibling = other && proof ? await verifiedSibling(ctx, s, state, other, proof, saved.credit) : undefined;
  if (typeof sibling === "string") return sibling;
  const otherMapping = sibling && await verifiedMapping(ctx, s, sibling.meeting);
  if (sibling && !otherMapping) return "Check the other calendar, approved program and active mapped closer.";
  const changes = chain.steps.filter(({ row }) => row.revision > chain.anchor).map(({ event }) => event);
  const moves = chain.joined ? await inspectJoinedMoves(ctx, s, state, changes) :
    effect === "move" ? await reviewedMoves(ctx, s, state, changes) : [];
  if (typeof moves === "string") return moves;
  if (chain.joined && (moves.length !== 2 || !await fitsOutcomeQueue(ctx, tenantId, closer._id, moves[1].to)))
    return "Verify the last appointment can appear in the assigned closer’s queue for a result.";
  try {
    const { identity, answers, submission } = await bookingInputs(ctx, s.conn, b, route);
    if (chain.joined && (!b.form?.id || b.form.id !== m.calvanaFormId ||
        !b.submissionId || b.submissionId !== m.calvanaSubmissionId ||
        (submission && (submission.deleted || submission.spam || submission.recoveryAt || submission.linkedConflict))))
      return "Verify the submission linked to the original appointment.";
    if (submission && (submission.workspaceId !== workspaceId ||
        (submission.leadId && submission.leadId !== lead._id) ||
        ((effect === "move" || other || contact || chain.importedMove) && submission.observed !== submission.applied) ||
        ((contact || chain.importedMove) && (submission.spam || submission.recoveryAt !== undefined)))) return checkRecords;
    // A completed deletion deliberately clears the contact and booking
    // references. Bind via the original meeting's submission ID and its
    // applied deletion. Never restore answers from an older event.
    if (submission && submission.deleted && (effect !== "move" || saved.answers.length ||
        submission.subjectId !== m.calvanaSubmissionId || submission.lastType !== "submission.deleted" ||
        submission.applied < 0 || submission.leadId || submission.bookingId || submission.formId ||
        submission.prospectId || submission.routedCalendarId)) return checkRecords;
    if (contact) identity.socialHandle = undefined;
    const { match, conflicts, potentialDuplicateLeadId, withholdPhone } = await inspectBookingIdentity(ctx, identity);
    if (match?.lead._id !== lead._id || conflicts?.length || potentialDuplicateLeadId || withholdPhone) return checkRecords;
    const owners = chain.joined ? await directContacts(ctx, state, identity) : undefined;
    if (chain.joined && !owners) return "Verify the saved email, phone and Instagram on the original appointment.";
    if (chain.joined && (!b.prospect?.email || !identity.phone ||
        await outstandingContactRequest(ctx, s.conn, state, b.prospect.email, identity.phone)))
      return "Check for competing bookings and outstanding requests for this person.";
    const stored = saved.answers.map((a) => canonical([a.questionLabelSnapshot, a.answerText])).sort();
    const expected = answers.map((a) => canonical([a.label.trim(), a.value.trim()])).sort();
    if (canonical(stored) !== canonical(expected)) return chain.joined ?
      "Verify the saved form answers against the invitation before reviewing the moves." : checkRecords;
    return { saved, moves, sibling, contact, stamp: await digest([lead, submission, prospect, commands, saved, host, calendar, program,
      closer._id, closer.role, route, identity, match.via, ...(owners ? [owners] : []), ...(contact ? [contact] : []), ...(sibling ? [sibling.consent, otherMapping] : [])]) };
  } catch (error) {
    if (error instanceof ConvexError) return checkRecords;
    throw error;
  }
}

export async function linkedPlan(
  ctx: QueryCtx, s: Scope, state: LinkedState | undefined, raw: unknown, b: CalvanaBooking, log: LinkedLog,
  sibling?: SiblingProof, contactExpiresAt?: number, joinedConsent?: JoinedConsent,
) {
  if (!state) return changedReview;
  const chain = await reviewedChain(ctx, s, state, b, raw, log, !!sibling);
  if (typeof chain === "string") return chain;
  if (!await hasRoom(ctx)) return checkLimit;
  const local = await verifyLocal(ctx, s, state, b, chain, sibling);
  if (typeof local === "string") return chain.joined ?
    "Calvana recorded a move after the host joined. " + local : local;
  const reviewer = await ctx.db.get("users", s.actor.userId);
  if (!reviewer || !await hasRoom(ctx)) return checkLimit;
  if (chain.joined && (!joinedConsent || !joinedReviewAvailable(joinedConsent)))
    return "Both moves match the saved events. The host joined the middle slot before moving it. " +
      "Calvana recorded both joins on the final call and marked it conducted. The original call stays scheduled in Magnus. No change is available.";
  const { anchor, through, decisions } = chain;
  let joined: JoinedTimes | undefined;
  if (chain.joined) {
    // The approved import ends at the video update. Preserve the occurrence
    // times of all three joins even after their receipt bodies are cleared.
    if (log.inspection !== "joinedMove" || chain.steps.length !== 7 || !b.outcome?.recordedAt) return checkChain;
    const [first, second] = local.moves;
    const [, , middle, , host, prospect] = chain.steps;
    joined = {
      originalAt: first.from, middleAt: first.to, finalAt: second.to,
      firstMovedAt: first.at, middleJoinedAt: middle.event.timestamp, secondMovedAt: second.at,
      hostJoinedAt: host.event.timestamp, prospectJoinedAt: prospect.event.timestamp,
      recordedAt: b.outcome.recordedAt,
    };
  }
  const at = joined?.recordedAt ?? chain.at;
  const effect = joined ? "moveAttendance" : local.sibling ? "cancelOnly" : chain.effect;
  if (chain.contact && (!contactExpiresAt || Date.now() >= contactExpiresAt)) return expiredContactReview;
  const key = await digest([joined ? ["linked-joined-v1", local.moves, joined, joinedConsent] :
    chain.contact ? "linked-contact-answer-v1" :
    effect === "move" ? ["linked-moves-v1", local.moves] : "linked-events-v1",
    s.actor, reviewer.role, s.version, s.cutover,
    log, local.stamp, anchor, through, effect, at, decisions, Date.now() < state.meeting.scheduledAt]);
  const plan: LinkedPlan = { key, anchor, through, effect, at, decisions };
  if (joined) {
    plan.joined = joined;
    plan.joinedConsent = joinedConsent;
  }
  if (chain.effect === "move") plan.moves = local.moves.map(({ from, to, hostChanged }) => ({ from, to, hostChanged }));
  if (local.sibling) plan.siblingAt = local.sibling.meeting.scheduledAt;
  return { plan, chain, state, saved: local.saved, moves: local.moves, sibling: local.sibling, contact: local.contact };
}

function abort(): never {
  throw new ConvexError({ kind: "linked_review_changed" });
}

export async function applyLinked(
  ctx: MutationCtx, s: Scope, b: CalvanaBooking, log: LinkedLog,
  approved: Exclude<Awaited<ReturnType<typeof linkedPlan>>, string>,
) {
  const { plan, chain, state, saved } = approved;
  const joined = plan.effect === "moveAttendance";
  if (joined) {
    if (log.inspection !== "joinedMove" || !chain.joined || !plan.joined ||
        !plan.joinedConsent || !joinedReviewAvailable(plan.joinedConsent)) abort();
  } else if (log.inspection && (log.inspection !== "taggedCancellation" ||
      !chain.contact || !approved.contact || plan.effect !== "cancel")) abort();
  const { obj, meeting, deal, lead } = state;
  const reviewedAt = Date.now();
  const reviewedBy = s.actor.userId;
  const { anchor, through, effect, key } = plan;
  const audit: Audit = {
    anchor, through, effect, key, reviewedAt, reviewedBy, original: meeting._id, final: meeting._id,
    ...(approved.sibling ? { siblingAt: approved.sibling.meeting.scheduledAt } : {}),
    terminal: chain.terminal, copy: chain.copy._id, retired: chain.retired?._id, events: [],
  };
  const rows = state.rows.filter(realEvent);
  const replacements: Replacement[] = [];
  for (const [i, row] of rows.entries()) {
    if (joined && !await hasRoom(ctx)) abort();
    const covered = row.revision <= anchor;
    const step = chain.steps[i - 1];
    const delivery = i === 0 ? log.events![0].review!.delivery : step.delivery;
    if (covered) {
      if (row.revision === anchor) {
        await ctx.db.patch("calvanaObjects", obj._id, {
          applied: anchor, lastType: row.type, lastEventAt: row.occurredAt,
        });
      }
    } else {
      const cursor = await ctx.db.get("calvanaObjects", obj._id);
      if (!cursor || cursor.applied !== row.revision - 1 || cursor.meetingId !== audit.final ||
          cursor.observed !== through || cursor.linkedConflict || step.event.timestamp <= state.baselineAt) abort();
      const move = approved.moves.find((leg) => leg.revision === row.revision);
      if (!!move !== (step.event.type === "booking.rescheduled")) abort();
      const result = await applySlot(ctx, s.conn, cursor, row, step.event, undefined, false,
        move ? { storedAnswers: saved.answers } : undefined);
      if (result.ignored || result.deleted || !result.meetingId || result.leadId !== lead._id) abort();
      if (move) {
        const replacement = { id: result.meetingId, move };
        if (!await verifyReplacement(ctx, meeting, audit.final, replacement, step.event,
          row.receivedAt, saved.answers)) abort();
        replacements.push(replacement);
        audit.final = result.meetingId;
      } else if (result.meetingId !== audit.final) abort();
      if ((effect === "move" && step.event.type === "booking.host_joined") ||
          (joined && !move)) {
        const intermediate = await ctx.db.get("meetings", audit.final);
        if (!intermediate || intermediate.status !== "scheduled" || !sameSlot(intermediate, step.event.booking) ||
            canonical(intermediate.calvanaEvidence) !== canonical(evidence(step.event.booking, row.receivedAt).calvanaEvidence))
          abort();
      }
      await recordApplied(ctx, cursor, row, result);
    }
    audit.events.push({ receipt: row._id, prior: row.state, action: covered ? "covered" : "applied" });
    await ctx.db.patch("calvanaReceipts", row._id, {
      ...(covered ? { state: "ignored" as const, coveredBy: chain.copy._id, body: undefined } : {}),
      reviewedBy, reviewedAt,
      protectedDelivery: { kind: "reviewed", providerId: row.eventId, revision: row.revision, digest: delivery },
    });
  }
  const cursor = await ctx.db.get("calvanaObjects", obj._id);
  const m = await ctx.db.get("meetings", audit.final);
  const updated = await ctx.db.get("opportunities", deal._id);
  const person = await ctx.db.get("leads", lead._id);
  if (!cursor || !m || !updated || !person || !await hasRoom(ctx) ||
      cursor.applied !== through || cursor.observed !== through || cursor.meetingId !== m._id ||
      cursor.baselineAt !== state.baselineAt || cursor.cancellationReviewId || cursor.linkedConflict ||
      cursor.driftReceiptId !== chain.retired?._id || cursor.lastEventAt !== chain.steps.at(-1)!.event.timestamp ||
      !sameSlot(m, b) || m.opportunityId !== deal._id ||
      m.assignedCloserId !== (replacements.at(-1)?.move.closerId ?? meeting.assignedCloserId) ||
      m.utmParams || m.attributionResolution !== meeting.attributionResolution ||
      updated.leadId !== lead._id || updated.assignedCloserId !== deal.assignedCloserId ||
      canonical(profile(person)) !== canonical(profile(lead)) ||
      canonical(saved) !== canonical(await records(ctx, state, replacements, approved.sibling?.meeting, joined)))
    abort();
  if (approved.contact) {
    const { identifiers, email, phone } = approved.contact;
    if (canonical(person.socialHandles) !== canonical(lead.socialHandles) ||
        canonical(await contactIdentifiers(ctx, state, email, phone)) !== canonical(identifiers) ||
        !await meetingCredit(ctx, m, saved.credit)) abort();
  }
  const expected = evidence(b, chain.steps.at(-1)!.row.receivedAt);
  if (chain.importedMove && canonical(m) !== canonical({ ...meeting, ...expected })) abort();
  if (m.calvanaFree !== expected.calvanaFree || m.calvanaConfirmed !== expected.calvanaConfirmed ||
      canonical(m.calvanaEvidence) !== canonical(expected.calvanaEvidence)) abort();
  if (effect === "cancelOnly") {
    if (!approved.sibling || m.status !== "canceled" || m.canceledAt !== plan.at ||
        m.calvanaCancellationLoss !== false || !await keptSibling(ctx, state, updated, approved.sibling, saved.credit) ||
        person.disposition !== lead.disposition || person.lifecycleStage !== lead.lifecycleStage ||
        canonical(person.lifecycleStageEnteredAt) !== canonical(lead.lifecycleStageEnteredAt)) abort();
  } else if (effect === "cancel") {
    if (m.status !== "canceled" || m.canceledAt !== plan.at || !m.calvanaCancellationLoss ||
        updated.stage !== "closed" || updated.outcome !== "lost" || updated.lostAt !== plan.at ||
        systemLossReasonOf(updated) !== "canceled") abort();
  } else if (effect === "move" || joined) {
    if (!replacements.length || replacements.length !== approved.moves.length || m.status !== "scheduled" ||
        !sameMovedDeal(state, updated, replacements) || person.disposition !== lead.disposition ||
        person.lifecycleStage !== lead.lifecycleStage ||
        canonical(person.lifecycleStageEnteredAt) !== canonical(lead.lifecycleStageEnteredAt)) abort();
    if (joined) {
      if (!plan.joined || !plan.joinedConsent || replacements.length !== 2 ||
          m.calvanaEvidence?.attendance !== "conducted" || m.calvanaEvidence.outcome !== "conducted" ||
          m.calvanaEvidence.outcomeRecordedAt !== plan.joined.recordedAt ||
          meetingAttendanceDisplay(m, reviewedAt) !== "not_recorded") abort();
      audit.joined = { middle: replacements[0].id, times: plan.joined, expiresAt: plan.joinedConsent.expiresAt };
    }
  } else if (m.status !== "scheduled" || canonical(updated) !== canonical(deal) || !await inOutcomeQueue(ctx, m)) abort();
  for (const status of ["pending", "held"] as const) {
    if (await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_state_and_revision", (q) =>
      q.eq("tenantId", obj.tenantId).eq("subjectId", obj.subjectId).eq("state", status).gte("revision", 0)).first())
      abort();
  }
  await retireMatchingCopy(ctx, cursor, reviewedAt);
  await ctx.db.patch("calvanaObjects", obj._id, { linkedReview: audit });
  const final = await ctx.db.get("calvanaObjects", obj._id);
  if (joined && (!await invitationCurrent(ctx, m) || !await inOutcomeQueue(ctx, m))) abort();
  if (!final || !currentSlot(final) || canonical(final.linkedReview) !== canonical(audit) ||
      (chain.retired && (await ctx.db.get("calvanaReceipts", chain.retired._id))?.state !== "ignored") ||
      !await hasRoom(ctx)) abort();
}
