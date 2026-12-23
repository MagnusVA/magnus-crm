import { v, type Infer } from "convex/values";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import { bookedProgramLabel } from "../../lib/meeting-program";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { findCalvanaFormLead, followMergeChain, inspectBookingIdentity, isPlaceholderPollutedLead } from "../leads/identityResolution";
import { attributionsForDeal, attributionsForMeeting } from "../lib/attribution/dealAttributions";
import { isInternalUtm } from "../lib/attribution/resolveAttribution";
import { issuedWhileSelected } from "../lib/bookingProvider";
import { currentSlot, hasHeldProgress, hasPayment, hasPendingWork } from "../lib/bookingSlots";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { sha256Hex } from "../lib/secretBox";
import { blockedIdentity, blockedReason } from "../pipeline/blocked";
import { earlierBookingWaiting, holdKeyFor } from "../pipeline/holdOrder";
import { open } from "./api";
import { originalCloser } from "./apply";
import { crmMatches } from "./appointmentReview";
import { retention } from "./bookingHistory";
import {
  bookedProgram, bookingInputs, credit, mappedHost, PROSPECT_MISMATCH, safeTags, targetDeal, type HeldTarget,
} from "./bookings";
import { bookingFields, canonical, deliveryDigest } from "./cancellation";
import { createLock } from "./commands";
import { contactHold, heldFormMismatch, originalHandleQuestion, retainedCreation } from "./contactAnswers";
import { liveOrderIssue } from "./contactOrder";
import { parseCalvanaEvent, receiptOccurredAt, type CalvanaBooking } from "./events";
import { requireReview, type HistoryProof, type HistorySource, type ReviewKind } from "./heldHistory";
import { savedSlot } from "./linkedHistory";
import { objectState } from "./objects";
import { originalInvitations } from "./originalInvitations";
import { setterQualification } from "./reviewed";
import { effectiveHosts, rosterWindow } from "./rosterHistory";
import { cutoffAt, setupAt } from "./routeHistory";
import { agreesWithCopy, untouchedCopy } from "./transferHistory";
import { transferEvidence } from "./transferProtection";
import { scope } from "./upcoming";

export const subject = v.object({ bookingId: v.string(), receiptId: v.optional(v.id("calvanaReceipts")) });
type Subject = Infer<typeof subject>;
type Receipt = Doc<"calvanaReceipts">;
type State = Awaited<ReturnType<typeof scope>>;
export const stale = "The booking or review changed. Reopen the appointment and check again.";
const pending = "Check the outstanding booking changes and requests before continuing.";
const conflict = "The saved contact or another call needs review. No changes were made.";
const routeIssue = "Check the approved calendar, form, program and host mappings for this invitation.";
const verifyPerson = "Magnus could not verify one matching person and their earlier Calendly call.";
const digest = (x: unknown) => sha256Hex(canonical(x));

async function local(ctx: QueryCtx, s: State, item: Subject) {
  const { bookingId, receiptId } = item;
  const { conn, actor, setup, cutover, version } = s;
  const { tenantId, workspaceId } = conn;
  requireReview(/^bkg_[A-Za-z0-9_-]{1,128}$/.test(bookingId), stale);
  const object = await objectState(ctx, tenantId, bookingId);
  requireReview(object && object.workspaceId === workspaceId && !object.heldReview && !object.linkedReview &&
    !object.linkedConflict && !object.canceledBeforeImport && !object.cancellationReviewId &&
    !object.contactReviewReceiptId && !object.spam && object.baselineAt === undefined &&
    object.reviewedThrough === undefined && object.transferThrough === undefined && !object.deleted &&
    (!object.transferAttempt || object.transferAttempt.deadline < Date.now()), pending);
  const budget = createLiveReadState();
  const load = async (id: string, max: number) => {
    const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_subjectId_and_revision", q =>
        q.eq("tenantId", tenantId).eq("subjectId", id)), max, budget, 3 * 1024 * 1024);
    requireReview(!capped && rows.length && rows.every(r => r.workspaceId === workspaceId), pending);
    return rows;
  };
  const all = await load(bookingId, 16);
  const booking = all.filter(r => !r.baseline);
  const [first] = booking;
  const pivot = booking.findIndex(r => r.state !== "applied");
  const held = booking[pivot];
  requireReview(first?.type === "booking.created" && first.occurredAt > Date.now() - retention &&
    first.occurredAt >= conn.connectedAt && first.occurredAt >= cutover &&
    held?.state === "held" && booking.length <= 12 && booking.at(-1)?.revision === object.observed &&
    booking.every((r, i) => !r.waitingFor && !r.reviewedBy && !r.protectedDelivery && !r.proposal &&
      !r.importReview && !r.coveredBy && r.fromLog !== undefined && !r.transferAudit &&
      (i < pivot ? r.meetingId === object.meetingId && r.state === "applied" :
        !r.meetingId && !!r.body && (i === pivot || r.state === "pending"))), pending);
  const tenant = await ctx.db.get("tenants", tenantId);
  const reviewer = await ctx.db.get("users", actor.userId);
  requireReview(reviewer?.tenantId === tenantId && tenant &&
    await issuedWhileSelected(ctx, tenant, "calvana", first.occurredAt), routeIssue);
  const meetings = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId",
    q => q.eq("tenantId", tenantId).eq("calvanaBookingId", bookingId)).take(2);
  let kind: ReviewKind;
  let copy: Receipt | undefined;
  let submission: Receipt[] = [];
  let form: Doc<"calvanaObjects"> | null = null;
  let prospect: Doc<"calvanaObjects"> | null = null;
  if (receiptId) {
    requireReview(!pivot && !object.driftReceiptId && held._id === receiptId && !object.meetingId && !object.leadId &&
      !object.transferReceiptId && object.applied === -1 && !meetings.length && booking.length === all.length, stale);
    if (contactHold(first) && booking.at(-1)?.type === "booking.cancelled") kind = "cancel";
    else if (contactHold(first) && first.reason === "phone_match_new_email") kind = "person";
    else if (first.reason === PROSPECT_MISMATCH || await heldFormMismatch(ctx, first)) kind = "setter";
    else requireReview(false, conflict);
    const creation = await retainedCreation(conn, first);
    requireReview(creation?.occurredAt === first.occurredAt && creation.booking.bookedAt === first.occurredAt, stale);
    const b = creation.booking;
    requireReview(b.prospect && b.calendar && b.submissionId && b.form &&
      (!object.prospectId || object.prospectId === b.prospect.id) &&
      !await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaSubmissionId",
        q => q.eq("tenantId", tenantId).eq("calvanaSubmissionId", b.submissionId!)).first(), conflict);
    if (kind !== "cancel") {
      form = await objectState(ctx, tenantId, b.submissionId);
      prospect = await objectState(ctx, tenantId, b.prospect.id);
      requireReview(form && form.workspaceId === workspaceId && !form.deleted && !form.setterReview &&
        !form.contactReviewReceiptId && !form.meetingId && !form.spam &&
        (!prospect || (prospect.workspaceId === workspaceId && prospect.applied === prospect.observed &&
          !prospect.spam && !prospect.deleted && !prospect.contactReviewReceiptId)), conflict);
      submission = await load(b.submissionId, 16);
      const last = submission.at(-1)!;
      requireReview(last.type === "submission.booked" && last.revision === form.observed &&
        submission.every(r => !r.baseline && !r.reviewedBy && !r.waitingFor && !r.proposal &&
          !r.protectedDelivery && !r.meetingId && r.fromLog !== undefined) &&
        (kind === "person" || (form.applied === form.observed && form.bookingId === b.id &&
          form.prospectId === b.prospect.id && form.formId === b.form.id &&
          submission.every(r => r.state === "applied" || r.state === "ignored"))), conflict);
    }
  } else {
    kind = "transfer";
    copy = all.find(r => r.baseline && r.state === "held");
    requireReview(pivot > 0 && booking[pivot - 1].revision === object.applied &&
      all.every(r => !r.baseline || r === copy || (r.state === "ignored" && r.type === "booking.snapshot")) &&
      held.type === "booking.host_changed" && transferEvidence(held) &&
      (!object.transferReceiptId || object.transferReceiptId === held._id) &&
      meetings.length === 1 && meetings[0]._id === object.meetingId && meetings[0].bookingProvider === "calvana" &&
      object.driftReceiptId === copy?._id && (!copy || (untouchedCopy(copy, meetings[0], false) &&
        !copy.body && !copy.transferAudit && !copy.meetingId && !copy.identityKey)) &&
      meetings[0].status === "scheduled" && !meetings[0].reassignedFromCloserId &&
      !meetings[0].canceledAt && !meetings[0].rescheduledFromMeetingId, pending);
  }
  const lock = await sha256Hex(tenantId + ":" + bookingId);
  requireReview(!await ctx.db.query("bookingCommands").withIndex("by_tenantId_and_providerBookingId",
    q => q.eq("tenantId", tenantId).eq("providerBookingId", bookingId)).first() &&
    !await ctx.db.query("bookingCommands").withIndex("by_tenantId_and_lock_and_createdAt",
      q => q.eq("tenantId", tenantId).eq("lock", lock)).first(), pending);
  const stamp = await digest([item, actor, reviewer.role, version, cutover, conn._id, conn.connectedAt, conn.approvedAt,
    setup, conn.catalog, conn.rosterPending, object, all, form, submission, prospect, meetings]);
  const source: HistorySource = { kind, conn, stamp, booking, submission };
  return { source, object, form, prospect, held, pivot, meeting: meetings[0], copy };
}

export async function reviewSource(ctx: QueryCtx, s: State, item: Subject) {
  return (await local(ctx, s, item)).source;
}

async function opened(conn: State["conn"], row: Receipt, expected: string) {
  requireReview(row.body, stale);
  const raw = JSON.parse(await open(conn, "event:" + row.eventId, row.body));
  const event = parseCalvanaEvent(raw);
  requireReview(event.kind === "booking" && !event.test && event.id === row.eventId &&
    event.workspaceId === conn.workspaceId && event.type === row.type && event.subjectId === row.subjectId &&
    event.revision === row.revision && row.occurredAt === receiptOccurredAt(event) &&
    expected === await deliveryDigest(raw), stale);
  return { row, event, fields: raw.data.object as Record<string, unknown>, delivery: expected };
}
type Local = Awaited<ReturnType<typeof local>>;

async function approvedHost(ctx: QueryCtx, s: State, id: string) {
  const matches = s.setup.hosts.filter(h => h.memberId === id);
  requireReview(matches.length === 1 && s.setup.hosts.filter(h =>
    h.userId === matches[0].userId).length === 1 && s.conn.catalog.members.filter(m => m.id === id).length === 1, routeIssue);
  const user = await mappedHost(ctx, s.conn, id);
  return { id: user._id, label: user.fullName || user.email, member: user.teamMemberId };
}

// A booked submission can already point to the guest through their latest
// Calvana meeting. Never use that pointer to choose the person or the deal.
async function returningGuest(
  ctx: QueryCtx, state: Local, b: CalvanaBooking, proof: HistoryProof, person: Doc<"leads">,
  setter: Doc<"calvanaObjects"> | null,
) {
  const { conn, submission } = state.source;
  const { tenantId } = conn;
  const member = conn.catalog.members.find(m => m.active && m.id === b.setterId);
  const email = member && normalizeEmail(member.email);
  requireReview(email && !isPlaceholderEmail(email) && proof.sealedSetterPhone &&
    submission.at(-1)?.state === "applied" && (!setter || setter.applied === setter.observed), conflict);
  const phone = await open(conn, "setter:" + proof.stamp, proof.sealedSetterPhone);
  requireReview(phone !== normalizePhone(person.phone ?? ""), conflict);
  const owner = await findCalvanaFormLead(ctx, { tenantId, email, phone });
  requireReview(owner !== person._id, conflict);
  let linked;
  if (setter?.leadId) {
    const lead = await ctx.db.get("leads", setter.leadId);
    requireReview(lead?.tenantId === tenantId, conflict);
    linked = await followMergeChain(ctx, lead);
    requireReview(linked && linked._id !== person._id && (!owner || owner === linked._id), conflict);
  }
  return { setter, owner, linked: linked?._id, phoneDigest: await digest([proof.stamp, phone]) };
}

async function earlierBooking(
  ctx: QueryCtx, source: HistorySource, b: CalvanaBooking, call: Doc<"meetings">, deal: Doc<"opportunities">,
) {
  const { tenantId, workspaceId } = source.conn;
  const id = call.calvanaBookingId;
  // The first booking can be scheduled after the second. Allow either
  // order, including adjacent calls, only when their intervals are disjoint.
  const priorEnd = call.scheduledAt + call.durationMinutes * 60_000;
  requireReview(Number.isFinite(call.scheduledAt) && Number.isFinite(priorEnd) && priorEnd > call.scheduledAt &&
    b.startAt && b.endAt && b.endAt > b.startAt &&
    (priorEnd <= b.startAt || b.endAt <= call.scheduledAt), conflict);
  requireReview(id && id !== b.id && call.bookingProvider === "calvana" &&
    call.calvanaFormId && call.calvanaFormId !== b.form?.id &&
    call.calvanaSubmissionId && call.calvanaSubmissionId !== b.submissionId &&
    call.status === "scheduled" && !call.canceledAt && !call.rescheduledFromMeetingId &&
    call._creationTime < source.submission.at(-1)!._creationTime &&
    deal.stage === "booked" && deal.outcome === "open" && deal.firstBookingProgramId &&
    call.bookingProgramMappingStatus === "mapped" && call.bookingProgramId === deal.firstBookingProgramId, conflict);
  const cursor = await objectState(ctx, tenantId, id);
  requireReview(cursor?.workspaceId === workspaceId && cursor.meetingId === call._id &&
    cursor.leadId === deal.leadId && !cursor.deleted && !cursor.spam && !cursor.contactReviewReceiptId &&
    (!cursor.prospectId || cursor.prospectId === call.calvanaProspectId) &&
    currentSlot(cursor) && cursor.applied === cursor.observed, conflict);
  const rows = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_type_and_revision", q =>
      q.eq("tenantId", tenantId).eq("subjectId", id).eq("state", "applied").eq("type", "booking.created")).take(2);
  const [receipt] = rows;
  requireReview(rows.length === 1 && receipt.workspaceId === workspaceId && receipt.meetingId === call._id &&
    !receipt.baseline && !receipt.reviewedBy && !receipt.importReview && !receipt.proposal &&
    receipt.fromLog !== undefined && receipt.occurredAt === call.createdAt && receipt.revision <= cursor.applied, conflict);
  return { cursor, receipt };
}

async function destination(
  ctx: QueryCtx, s: State, state: Local, b: CalvanaBooking, proof: HistoryProof, assignment: Id<"users">,
) {
  const { conn } = s;
  const { tenantId } = conn;
  const { held, source, object, form, prospect } = state;
  const { kind } = source;
  requireReview((kind === "setter" || kind === "person") && form && b.form && b.calendar && b.host &&
    b.prospect && b.prospect.email && b.startAt && b.endAt && b.bookedAt && b.submissionId, conflict);
  const routes = s.setup.forms.filter(f => f.formId === b.form?.id);
  const route = routes[0];
  const calendar = conn.catalog.calendars.find(c => c.id === b.calendar!.id);
  requireReview(routes.length === 1 && calendar?.active && route.handleQuestion &&
    (route.purpose === "program" || route.purpose === "routing") &&
    await originalHandleQuestion(ctx, conn, b.form.id, b.bookedAt), routeIssue);
  const program = await bookedProgram(ctx, conn, calendar);
  const programId = program.bookingProgramId;
  const direct = program.bookingProgramMappingStatus === "direct";
  const expectedProgram = direct ? null : programId;
  requireReview(expectedProgram !== undefined && !isInternalUtm(safeTags(b)), routeIssue);
  // The calendar pool can change. Require an unchanged approved program,
  // form edge and individual host mapping, plus the provider event log.
  const prior = await setupAt(ctx, conn, b.bookedAt);
  const cutoff = await cutoffAt(ctx, conn, b.bookedAt);
  // A Direct route assigns no program. Only an explicit choice and the
  // same sole original host at booking and review can establish it.
  if (direct) {
    requireReview(kind === "setter" && route.purpose === "routing" && prior?.routes &&
      calendar.hosts[0] === b.host.id && conn.catalog.forms.some(f =>
        f.id === route.formId && f.calendars.includes(calendar.id)), routeIssue);
    const window = await rosterWindow(ctx, conn, calendar.id, b.bookedAt);
    const hosts = window && effectiveHosts(prior, calendar.id, window.before);
    requireReview(hosts?.length === 1 && hosts[0] === b.host.id, routeIssue);
  }
  if (prior) {
    requireReview(prior.changedAt < b.bookedAt && (!cutoff || cutoff.version < prior.version) &&
      prior.mappings?.calendars.find(c => c.calendarId === calendar.id)?.programId === expectedProgram &&
      prior.mappings.hosts.find(h => h.memberId === b.host?.id)?.userId === assignment &&
      canonical(prior.mappings.forms.find(f => f.formId === route.formId)) === canonical(route) &&
      (prior.routes ? prior.routes.workspaceId === conn.workspaceId &&
        prior.routes.forms.some(f => f.id === route.formId && f.calendars.includes(calendar.id)) :
        prior.changedAt === conn.approvedAt), routeIssue);
  } else requireReview(conn.approvedAt && conn.approvedAt < b.bookedAt && !cutoff, routeIssue);
  const { identity } = await bookingInputs(ctx, conn, b, route);
  const handle = normalizeInstagramHandle(identity.socialHandle?.rawValue ?? "");
  requireReview(handle && identity.email && identity.phone, conflict);
  const emailKey = await holdKeyFor(tenantId, identity.email);
  const lock = await sha256Hex(tenantId + ":" + createLock(calendar.id, identity.email));
  const commands = await ctx.db.query("bookingCommands").withIndex("by_tenantId_and_lock_and_createdAt",
    q => q.eq("tenantId", tenantId).eq("lock", lock)).take(10);
  requireReview(commands.length < 10 && !commands.some(c => c.state === "sending" || c.state === "uncertain") &&
    emailKey && held.identityKey === emailKey && !await earlierBookingWaiting(ctx, held, emailKey), pending);
  let person: Doc<"leads"> | undefined;
  let priorCall: Doc<"meetings"> | undefined;
  let priorDeal: Doc<"opportunities"> | undefined;
  let returning;
  if (kind === "person") {
    let id: Id<"leads"> | undefined;
    try {
      await inspectBookingIdentity(ctx, identity);
    } catch (error) {
      const matches = blockedIdentity(error)?.conflicts;
      if (blockedReason(error) === "phone_match_new_email" && matches?.length === 1 && matches[0].via === "phone")
        id = matches[0].leadId;
    }
    requireReview(id && !await isPlaceholderPollutedLead(ctx, id), verifyPerson);
    const people = await crmMatches(ctx, tenantId, {
      id: b.id, prospectId: b.prospect.id, email: identity.email, phone: identity.phone, instagram: handle, start: b.startAt,
    }, { submission: form.leadId, prospect: prospect?.leadId });
    const check = await originalInvitations(ctx, conn, held, people, object, form, prospect);
    const calls = people.matches[0]?.calls.filter(c => c.provider === "calendly");
    requireReview(check.status === "compared" && check.phone === "same" && check.email === "username" &&
      check.resumed && calls?.length === 1, verifyPerson);
    priorCall = (await ctx.db.get("meetings", calls[0].id)) ?? undefined;
    requireReview(priorCall?.tenantId === tenantId && priorCall.scheduledAt < b.bookedAt, verifyPerson);
    priorDeal = (await ctx.db.get("opportunities", priorCall.opportunityId)) ?? undefined;
    requireReview(priorDeal?.tenantId === tenantId && priorDeal.leadId === id &&
      priorDeal.stage === "booked" && priorDeal.outcome === "open" &&
      priorDeal.firstBookingProgramId && priorDeal.firstBookingProgramId !== programId, verifyPerson);
    person = (await ctx.db.get("leads", id)) ?? undefined;
    requireReview(person?.tenantId === tenantId, verifyPerson);
  } else {
    const setter = proof.earlierProspect ? await objectState(ctx, tenantId, proof.earlierProspect) : null;
    requireReview(proof.earlierProspect && (!setter || (setter.workspaceId === conn.workspaceId &&
      !setter.deleted && !setter.spam && !setter.contactReviewReceiptId)), conflict);
    const inspected = await inspectBookingIdentity(ctx, identity);
    person = inspected.match?.lead;
    requireReview(!inspected.conflicts?.length && !inspected.withholdPhone && !inspected.potentialDuplicateLeadId &&
      (!person || (person._id !== setter?.leadId &&
        !await isPlaceholderPollutedLead(ctx, person._id))) &&
      (!prospect?.leadId || prospect.leadId === person?._id), conflict);
    if (person && person._id === form.leadId) {
      requireReview(direct && normalizeEmail(person.email ?? "") === identity.email &&
        normalizePhone(person.phone ?? "") === identity.phone, conflict);
      returning = await returningGuest(ctx, state, b, proof, person, setter);
    }
  }
  const order = await liveOrderIssue(ctx, conn, held, b, identity, person);
  requireReview(!order, order ?? pending);
  const deal = person && await targetDeal(ctx, tenantId, person._id, programId, b.bookedAt);
  requireReview(!returning || !deal, conflict);
  const heldCredits = deal && await attributionsForDeal(ctx, tenantId, deal._id);
  let qualification;
  if (deal) {
    requireReview(kind === "setter" && deal.tenantId === tenantId && deal.outcome === "open" &&
      (!deal.assignedCloserId || deal.assignedCloserId === assignment) &&
      !await hasPendingWork(ctx, deal._id) && !await hasHeldProgress(ctx, deal._id) &&
      !await hasPayment(ctx, deal._id), conflict);
    if (deal.stage === "qualified" && deal.source === "slack_qualified") {
      qualification = await setterQualification(ctx, deal, handle, b.bookedAt, heldCredits!);
      requireReview(typeof qualification !== "string", "The original Slack qualification or credit needs review.");
    } else requireReview(deal.stage === "booked" && deal.firstBookingProgramId === programId, conflict);
  }
  const history = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaProspectId_and_createdAt",
    q => q.eq("tenantId", tenantId).eq("calvanaProspectId", b.prospect!.id)).order("desc").take(9);
  requireReview(history.length <= 8 && (!history.length || (kind === "setter" && !!person)), conflict);
  // Intake considers every status when choosing the latest prospect meeting.
  requireReview(!returning || history.length === 1, conflict);
  let earlier;
  for (const call of history) {
    const owner = await ctx.db.get("opportunities", call.opportunityId);
    requireReview(call.createdAt < b.bookedAt && owner?.tenantId === tenantId &&
      owner.leadId === person?._id && call.scheduledAt !== b.startAt, conflict);
    if (returning) {
      earlier = await earlierBooking(ctx, source, b, call, owner);
      priorDeal = owner;
    }
  }
  if (person) {
    const slots = await ctx.db.query("meetings").withIndex("by_tenantId_and_scheduledAt",
      q => q.eq("tenantId", tenantId).eq("scheduledAt", b.startAt!)).take(65);
    requireReview(slots.length <= 64, conflict);
    for (const call of slots) {
      if (call.status !== "scheduled") continue;
      const owner = await ctx.db.get("opportunities", call.opportunityId);
      requireReview(owner?.tenantId === tenantId && owner.leadId !== person._id, conflict);
    }
  }
  const tags = safeTags(b);
  const { resolvedAt: _time, ...attribution } = await credit(ctx, conn, b, tags, route, !!deal && deal.createdAt > b.bookedAt);
  const base = { assignment, receiptId: held._id, submissionId: b.submissionId };
  const target: HeldTarget = kind === "person"
    ? { ...base, kind, personId: person!._id }
    : { ...base, kind, personId: person?._id, dealId: deal?._id };
  return { target, deal, person, program, priorCall, priorDeal, qualification, heldCredits, history, attribution,
    ...(returning && { returning, earlier }) };
}

export type Plan = {
  kind: ReviewKind; key: string; expiresAt: number; at: number; through: number;
  person?: string; program?: string; closer?: string; originalCloser?: string; priorAt?: number;
  newDeal?: boolean; outsidePool?: boolean; attendance?: boolean; handoff?: boolean;
};

export async function evaluate(
  ctx: QueryCtx, s: State, item: Subject, proof: HistoryProof, expiresAt: number,
) {
  requireReview(Date.now() < expiresAt && expiresAt <= Date.now() + 120_000, stale);
  const state = await local(ctx, s, item);
  const { source, meeting, object, held, pivot } = state;
  const { stamp, conn, kind, booking, submission } = source;
  requireReview(proof.stamp === stamp && booking.length === proof.booking.length &&
    submission.length === proof.submission.length &&
    booking.every((r, i) => !r.replayedDigest || r.replayedDigest === proof.booking[i]) &&
    submission.every((r, i) => !r.replayedDigest || r.replayedDigest === proof.submission[i]), stale);
  const events = await Promise.all(booking.slice(pivot).map((row, i) => opened(conn, row, proof.booking[pivot + i])));
  const { booking: original } = events[0].event;
  const final = events.at(-1)!.event.booking;
  requireReview(original.startAt && original.endAt && original.host && final.host && final.calendar, stale);
  const details = { kind, expiresAt, at: original.startAt, through: object.observed };
  // The envelope changes on every read. The verified value is part of
  // destination evidence only when it was required to resolve this form.
  const { sealedSetterPhone: _sealed, ...stable } = proof;
  const keyFor = (evidence: unknown) => digest(["held-call-v1", stable, details, evidence]);
  if (kind === "cancel") {
    const canceledAt = final.outcome?.recordedAt;
    requireReview(canceledAt && canceledAt < original.startAt && final.status === "cancelled", stale);
    return { kind, state, events, canceledAt, plan: { ...details, key: await keyFor(canceledAt) } as Plan };
  }
  const { tenantId } = conn;
  const calendar = conn.catalog.calendars.find(c => c.id === final.calendar?.id);
  requireReview(calendar?.active && !conn.rosterPending?.calendarIds.includes(calendar.id), routeIssue);
  const change = events.find(e => e.event.type === "booking.host_changed");
  const fromId = kind === "transfer" ? meeting.calvanaHostId : original.host.id;
  requireReview(fromId && (change ? fromId !== final.host.id : fromId === final.host.id), routeIssue);
  const from = await approvedHost(ctx, s, fromId);
  const to = change ? await approvedHost(ctx, s, final.host.id) : from;
  let existing;
  let target;
  if (kind === "transfer") {
    const { copy } = state;
    if (copy) {
      requireReview(change && change.row._id === held._id && copy.occurredAt === original.bookedAt &&
        change.event.timestamp <= copy.receivedAt && copy.snapshotInvitation === await digest(bookingFields(change.fields)) &&
        await agreesWithCopy(conn, { copy, meeting }, original), pending);
    }
    const deal = await ctx.db.get("opportunities", meeting.opportunityId);
    requireReview(meeting.calvanaEvidence && meeting.assignedCloserId === from.id &&
      deal?.tenantId === tenantId && deal.assignedCloserId === from.id && deal.stage === "booked" &&
      deal.outcome === "open" && deal.leadId === object.leadId && proof.original === await savedSlot(meeting) &&
      from.id === await originalCloser(ctx, meeting, held) && !await hasPayment(ctx, deal._id), conflict);
    const person = await ctx.db.get("leads", deal.leadId);
    requireReview(person?.tenantId === tenantId && person.status !== "merged" && !person.mergedIntoLeadId, conflict);
    existing = { deal, person, credits: await attributionsForMeeting(ctx, tenantId, meeting._id) };
  } else {
    target = await destination(ctx, s, state, original, proof, from.id);
  }
  const person = existing?.person ?? target?.person;
  const plan: Plan = {
    ...details, key: await keyFor([from, to, existing, target]), closer: to.label,
    person: person?.fullName || person?.email || original.prospect?.name,
    program: target ? bookedProgramLabel(target.program) : meeting?.bookingProgramName,
    priorAt: target?.priorCall?.scheduledAt,
    ...(change && { originalCloser: from.label, handoff: true }),
    ...(!existing && { newDeal: !target?.deal }),
    outsidePool: !calendar.hosts.includes(fromId) || !calendar.hosts.includes(final.host.id),
    attendance: events.some(e => ["booking.host_joined", "booking.prospect_joined", "booking.outcome_recorded"].includes(e.row.type)),
  };
  // Both joins and any outcome are applied from their own later events.
  // This assignment itself supplies no inferred attendance change.
  const transfer = change ? { from: from.id, to: to.id, booked: from.id, elapsed: false } : undefined;
  return { kind, state, events, target, existing, transfer, plan };
}
