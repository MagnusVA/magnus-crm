import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { fitsOutcomeQueue } from "../closer/dashboard";
import { captureCredit, resparkCredit, type DealAttributionSource } from "../lib/attribution/dealAttributions";
import { hasPayment, hasPendingWork } from "../lib/bookingSlots";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { computePersonTouches } from "../lib/touches";
import { open, request } from "./api";
import { sameHandle, sameInvitation, type CancellationProof, type OriginalProof } from "./bookingHistory";
import { CHANGED_ROUTE, OUTSIDE_BOOKING_WINDOW, targetDeal } from "./bookings";
import { CalvanaError } from "./client";
import { parseCalvanaBooking, parseCalvanaEvent, type CalvanaBooking } from "./events";
import { completeAnswers, objectState, retainedCreation } from "./inbox";
import { outstandingCreate } from "./inboxQueue";
import { legacyIssue, verifyLegacyLoss, type LegacyInvitation, type LegacyProof } from "./legacyCancellation";
import { routeIssue } from "./legacyRoute";
import { page } from "./sync";
import { assess, personIssue, queued, rejectedBooking, type scope } from "./upcoming";

type Scope = Awaited<ReturnType<typeof scope>>;
type Lead = Doc<"leads">;
type Deal = Doc<"opportunities">;
type Candidate = NonNullable<Awaited<ReturnType<typeof assess>>>;
type LeadGen = Extract<DealAttributionSource, { kind: "capture" | "respark" }>;
type Consent = {
  key: string; target: "new" | "qualified"; dealId?: Id<"opportunities">;
  prior?: { dealId: Id<"opportunities">; lostAt: number; canceledAt?: number; providerCanceledAt?: number };
  original?: { revisions: number[]; copies: number; currentAssignment: boolean; assignmentNotes?: string[];
    tracked?: true; legacyRoute?: true; elapsed?: true };
  reopens: boolean; leadGen: LeadGen["kind"][];
};
type CreditPlan = { retained: Doc<"dealAttributions">[]; leadGen: LeadGen[]; closerMemberId?: Id<"teamMembers"> };
type FormCheck = { version: string; eventId: string; body: string; question: string; required: boolean };
export type ScheduleCheck = { contacts: string[]; checked: string[]; routeDigest?: string; elapsed?: true; cancellation?: true };
type Decision = { issue: string; invitation?: LegacyInvitation; forms?: FormCheck[] } | {
  consent: Consent; candidate: Candidate; credit: CreditPlan; forms: FormCheck[]; proof?: OriginalProof;
};

const checkHistory = "Check the person’s deals, tasks and previous calls before importing.";
const checkIdentity = "Magnus couldn’t verify a unique Instagram match from before this booking.";
const checkSlack = "Verify the original Slack qualification and its setter before linking this deal.";
export const checkSchedule = "Magnus couldn’t verify the full Calvana schedule and form details. Check the booking again.";
const checkReceipts = "Magnus couldn’t verify all waiting Calvana bookings. Check the Inbox before importing.";

function contactKeys(
  conn: Scope["conn"], b: CalvanaBooking, raw: unknown, keys: Set<string>,
  source: "booking" | "retained" | "required" | "verified-absent" = "booking",
) {
  if (!b.prospect) return false;
  keys.add("prospect:" + b.prospect.id);
  const email = b.prospect.email && normalizeEmail(b.prospect.email);
  const phone = b.prospect.phone && normalizePhone(b.prospect.phone);
  if (email && !isPlaceholderEmail(email)) keys.add("email:" + email);
  if (phone) keys.add("phone:" + phone);
  // Calvana can shorten an unrelated long answer. The parser omits cut
  // answers, so require the configured identity answer to survive intact.
  const form = conn.mappings?.forms.find((f) => f.formId === b.form?.id);
  if (b.truncated && b.submissionId && !b.form) return false;
  const question = form?.handleQuestion;
  if (question && isRecord(raw) && Array.isArray(raw.answers)) {
    const answers = raw.answers.filter((a) => isRecord(a) && a.question_id === question);
    if (answers.length > 1) return false;
    const answer = answers[0];
    if (answer && answer.truncated !== true && !(answer.value === null && answer.text === "")) {
      if (answer.type !== "text" || !sameHandle(answer.value, answer.text ?? answer.value)) return false;
      // The parser can omit an answer with an unreadable label. Keep the
      // submitted handle in the collision check even when it isn't shown.
      const typed = normalizeInstagramHandle(answer.value);
      if (typed) keys.add("instagram:" + typed);
    }
  }
  let foundHandle = false;
  for (const answer of b.answers ?? []) {
    if (!question || answer.id !== question) continue;
    if (answer.type !== "text" || answer.value.length > 256) return false;
    const handle = normalizeInstagramHandle(answer.value);
    if (handle) {
      foundHandle = true;
      keys.add("instagram:" + handle);
    }
  }
  // A retained event with a submission can defer this check until the
  // action fetches the full answers. Schedule reads cannot defer it.
  if (source === "verified-absent" || (source === "retained" && b.submissionId)) return true;
  return (!b.truncated && source !== "required") || !question || foundHandle;
}

// Historical creates release their identity key to keep live calls moving.
// They can still be the same person, even after their start time has passed.
async function competingCreate(
  ctx: QueryCtx, conn: Scope["conn"], id: string, keys: Set<string>, forms: FormCheck[],
) {
  const budget = createLiveReadState();
  for (const state of ["held", "pending"] as const) {
    const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_type_and_receivedAt", (q) =>
        q.eq("tenantId", conn.tenantId).eq("state", state).eq("type", "booking.created")), 32, budget, 1024 * 1024);
    if (capped) return checkReceipts;
    for (const row of rows) {
      if (row.workspaceId !== conn.workspaceId || row.subjectId === id) continue;
      const other = await retainedCreation(conn, row);
      const contacts = new Set<string>();
      if (!other || !contactKeys(conn, other.booking, JSON.parse(other.raw).data.object, contacts, "retained"))
        return checkReceipts;
      if ([...contacts].some((key) => keys.has(key)))
        return "Another waiting Calvana booking shares this person’s contact details. Compare both calls.";
      // Events may omit trailing answers without a truncation marker. The
      // retry worker can also replace a handle when filling a shortened answer.
      const b = other.booking;
      const question = conn.mappings?.forms.find((f) => f.formId === b.form?.id)?.handleQuestion;
      if (question && ((b.truncated && b.submissionId) || !b.answers?.some((a) => a.id === question))) {
        if (!b.submissionId || !row.body || forms.length >= 8) return checkReceipts;
        const field = conn.catalog.forms.find((f) => f.id === b.form?.id)?.questions.find((q) => q.id === question);
        // A retry can change the hold without changing the receipt ID.
        forms.push({ version: await sha256Hex(JSON.stringify(row)), eventId: row.eventId,
          body: row.body, question, required: field?.required !== false });
      }
    }
  }
}

// Both start filters are exclusive, to the millisecond. Split at the
// invitation's end so the first range also covers calls that have since
// started. Exhaust the second range: an older, long call could overlap.
async function elapsedAppointments(
  ctx: ActionCtx, conn: Scope["conn"], booking: CalvanaBooking, original: unknown, contacts: Set<string>,
) {
  if (!booking.startAt || !booking.endAt || !booking.host || !original) return false;
  const end = booking.endAt;
  const seen = new Set<string>();
  for (const past of [false, true]) {
    const bounds = past
      ? { start_before: new Date(end).toISOString(), sort: "-start_at" }
      : { start_after: new Date(end - 1).toISOString(), sort: "start_at" };
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 4; i++) {
      const result = page.parse(await request(ctx, conn, "/bookings", {
        history: true, query: { ...bounds, status: "scheduled", limit: 200, cursor },
      }));
      if (result.data.length > 200) return false;
      for (const item of result.data) {
        if (!isRecord(item) || ("workspace_id" in item && item.workspace_id !== conn.workspaceId)) return false;
        const b = parseCalvanaBooking(item);
        if (seen.has(b.id) || b.status !== "scheduled" || !b.startAt || !b.endAt || b.endAt <= b.startAt ||
            (b.startAt < end) !== past) return false;
        seen.add(b.id);
        if (b.id === booking.id) {
          if (!sameInvitation(item, original)) return false;
          continue;
        }
        if (b.endAt <= booking.startAt) continue;
        if (past && (!b.host || b.host.id === booking.host.id)) return false;
        if (!contactKeys(conn, b, item, contacts)) return false;
      }
      if (!result.has_more) {
        if (result.next_cursor !== null) return false;
        break;
      }
      if (i === 3 || !result.next_cursor?.trim() || result.next_cursor.length > 20_000 ||
          cursors.has(result.next_cursor)) return false;
      cursor = result.next_cursor;
      cursors.add(cursor);
    }
  }
  return seen.has(booking.id);
}

// A different Calvana prospect can still have the same Instagram, phone or
// email. Read a bounded schedule, keeping only comparison keys inside Convex.
export async function otherAppointments(
  ctx: ActionCtx, conn: Scope["conn"], booking: CalvanaBooking, forms: FormCheck[],
  original?: unknown, elapsed?: true,
): Promise<ScheduleCheck | null> {
  const contacts = new Set<string>();
  for (const form of forms) {
    const raw = await open(conn, "event:" + form.eventId, form.body);
    const full = await completeAnswers(ctx, conn, raw, true).catch((error: unknown) => {
      // A removed submission belongs to a different booking. Still show
      // this appointment's comparison, without offering an import.
      if (error instanceof CalvanaError && error.status === 404) return null;
      throw error;
    });
    if (!full) return null;
    const envelope = JSON.parse(full);
    const completed = parseCalvanaEvent(envelope);
    // A cut answer is absent from the parsed list. Only accept an unanswered
    // optional question if neither the retained nor full answers include it.
    const required = form.required || [JSON.parse(raw), envelope].some((event) =>
      event.data.object.answers?.some((a: { question_id: string }) => a.question_id === form.question));
    if (completed.kind !== "booking" ||
        !contactKeys(conn, completed.booking, envelope.data.object, contacts, required ? "required" : "verified-absent"))
      return null;
  }
  if (elapsed) {
    if (!await elapsedAppointments(ctx, conn, booking, original, contacts)) return null;
    return { contacts: [...contacts], checked: forms.map((f) => f.version), elapsed };
  }
  // A replacement may have already started. Include every scheduled slot
  // since the original was made, and reject the canceled ID if it reappears.
  const cancellation = booking.status === "cancelled";
  if (cancellation && !booking.bookedAt) return null;
  const after = new Date(cancellation ? booking.bookedAt! - 1 : Date.now()).toISOString();
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let found = false;
  let cursor: string | undefined;
  for (let i = 0; i < 4; i++) {
    const result = page.parse(await request(ctx, conn, "/bookings", {
      history: true,
      query: { start_after: after, status: "scheduled", sort: "start_at", limit: 200, cursor },
    }));
    if (result.data.length > 200) return null;
    for (const item of result.data) {
      if (item && typeof item === "object" && "workspace_id" in item && item.workspace_id !== conn.workspaceId)
        return null;
      const b = parseCalvanaBooking(item);
      if (b.status !== "scheduled") return null;
      if (cancellation) {
        if (b.id === booking.id || seen.has(b.id) || !b.startAt || b.startAt < booking.bookedAt!) return null;
        seen.add(b.id);
      }
      if (b.id === booking.id) {
        if (found || (original === undefined
          ? JSON.stringify(booking) !== JSON.stringify(b)
          : !sameInvitation(item, original))) return null;
        found = true;
        continue;
      }
      if (!contactKeys(conn, b, item, contacts)) return null;
    }
    if (!result.has_more) {
      const schedule = { contacts: [...contacts], checked: forms.map((f) => f.version) };
      if (cancellation) return result.next_cursor === null ? { ...schedule, cancellation: true } : null;
      return found ? schedule : null;
    }
    if (!result.next_cursor || cursor === result.next_cursor) return null;
    if (cancellation && (!result.next_cursor.trim() || result.next_cursor.length > 20_000 ||
        cursors.has(result.next_cursor))) return null;
    cursors.add(result.next_cursor);
    cursor = result.next_cursor;
  }
  return null;
}

async function qualification(ctx: QueryCtx, deal: Deal, handle: string, before: number,
  canceled?: Doc<"meetings">) {
  const { tenantId } = deal;
  if (deal.source !== "slack_qualified" || deal.createdAt >= before || deal._creationTime >= before) return checkSlack;
  if (deal.paymentReceivedAt || deal.potentialDuplicateLeadId || deal.nextMeetingId || deal.soldProgramId ||
      await hasPayment(ctx, deal._id) || await hasPendingWork(ctx, deal._id)) return checkHistory;
  if (!canceled && (deal.firstMeetingId || deal.firstBookedAt || deal.latestMeetingId ||
      deal.firstBookingProgramId || deal.firstBookingProgramMappingStatus)) return checkHistory;
  const credit = await readLiveQueryRows(ctx.db.query("dealAttributions")
    .withIndex("by_tenantId_and_opportunityId_and_role", (q) =>
      q.eq("tenantId", tenantId).eq("opportunityId", deal._id)), 16);
  if (credit.capped || credit.rows.some((r) => {
    if (r.role === "setter") return !!r.meetingId || r.source.kind !== "slack_qualification";
    if (r.role === "lead_gen") return !!r.meetingId || !["capture", "respark"].includes(r.source.kind);
    if (!canceled || r.meetingId !== canceled._id) return true;
    return r.role === "closer" ? r.source.kind !== "booking_closer" : r.source.kind !== "booking_utm";
  })) return "Check the setter and booking credit on the existing deal before importing.";
  if (canceled) {
    const closers = credit.rows.filter((r) => r.role === "closer");
    if (closers.length !== 1 || closers[0].source.kind !== "booking_closer" ||
        closers[0].source.userId !== canceled.assignedCloserId)
      return "Magnus couldn’t verify the original closer’s credit on the canceled call.";
  }
  return setterQualification(ctx, deal, handle, before, credit.rows);
}

// Both the original booking check and a review of a superseded schedule
// copy must identify exactly the qualification that earned the setter credit.
export async function setterQualification(
  ctx: QueryCtx, deal: Deal, handle: string, before: number, rows: Doc<"dealAttributions">[],
) {
  const { tenantId, leadId } = deal;
  const setters = rows.filter((r) => r.role === "setter");
  const source = setters[0]?.source;
  if (setters.length !== 1 || source?.kind !== "slack_qualification") return checkSlack;
  // Duplicate Slack submissions leave an audit event on the original
  // deal. Only the event named by the setter credit can authorize the join.
  const events = await readLiveQueryRows(ctx.db.query("slackQualificationEvents")
    .withIndex("by_tenantId_and_opportunityId", (q) => q.eq("tenantId", tenantId).eq("opportunityId", deal._id)), 32);
  const event = events.rows.find((r) => r._id === source.qualificationEventId);
  if (events.capped || !event || event.resultKind !== "created_opportunity" ||
      events.rows.some((r) => r.leadId !== leadId || r.platform !== "instagram" ||
        normalizeInstagramHandle(r.handleSnapshot) !== handle || (r !== event && r.resultKind !== "duplicate_pending")) ||
      event.submittedAt >= before || event._creationTime >= before || !deal.qualifiedBy ||
      event.slackUserId !== source.slackUserId || event.slackUserId !== deal.qualifiedBy.slackUserId ||
      event.slackTeamId !== deal.qualifiedBy.slackTeamId || event.submittedAt !== deal.qualifiedBy.submittedAt) return checkSlack;
  return { event, events: events.rows, credit: rows };
}

// An old loss may corroborate a person's identity, never serve as the
// destination. Both the loss and any canceled invitation must predate the
// current attempt. Reject a later decision even if its date was backfilled.
async function priorLoss(ctx: QueryCtx, deal: Deal, handle: string, before: number, checkLegacy: boolean) {
  const { lostAt } = deal;
  if (deal.stage !== "closed" || deal.outcome !== "lost" || !lostAt || !Number.isFinite(before) || lostAt < deal.createdAt ||
      lostAt >= before || deal.updatedAt >= before)
    return "Check the earlier loss date and the last change to that deal. Both must predate this booking attempt.";
  const calls = await ctx.db.query("meetings")
    .withIndex("by_opportunityId", (q) => q.eq("opportunityId", deal._id)).take(2);
  if (calls.length > 1) return "The earlier deal has multiple calls. Check their outcomes before importing.";
  const call = calls[0];
  if (call && (call.tenantId !== deal.tenantId || call.calvanaBookingId ||
      (call.bookingProvider ?? "calendly") !== "calendly" || !call.calendlyInviteeUri || !call.calendlyEventUri ||
      call.status !== "canceled" || !call.canceledAt || call.canceledAt < call.createdAt || call.canceledAt >= before ||
      !Number.isFinite(call.scheduledAt) || !Number.isFinite(call.durationMinutes) || call.durationMinutes <= 0 ||
      call.scheduledAt + call.durationMinutes * 60_000 >= before || call._creationTime >= before ||
      call.rescheduledFromMeetingId || call.heldMarkedAt || call.soldProgramId))
    return "Verify that the earlier Calendly call was canceled and ended before this booking attempt.";
  if (call && (deal.firstMeetingId !== call._id || (deal.latestMeetingId && deal.latestMeetingId !== call._id) ||
      deal.assignedCloserId !== call.assignedCloserId))
    return "Check the earlier deal’s meeting links and assigned closer against the canceled call.";
  const facts = call && await ctx.db.query("calendlyBookingFacts")
    .withIndex("by_tenantId_and_eventUri_and_inviteeUri", (q) => q.eq("tenantId", deal.tenantId)
      .eq("eventUri", call.calendlyEventUri!).eq("inviteeUri", call.calendlyInviteeUri!)).take(2);
  const fact = facts?.[0];
  if (call && (facts.length > 1 || (!fact && !checkLegacy)))
    return "Magnus couldn’t find a unique Calendly booking record for the canceled call.";
  if (call && fact && fact.canceledAt !== call.canceledAt)
    return "The Calendly cancellation time differs from the CRM record. Check the original invitation.";
  if (call && (fact?.rescheduled || await ctx.db.query("meetings").withIndex("by_rescheduledFromMeetingId",
    (q) => q.eq("rescheduledFromMeetingId", call._id)).first()))
    return "The earlier Calendly call was rescheduled. Check the replacement call before importing.";
  const proof = await qualification(ctx, deal, handle, before, call);
  if (proof === checkSlack) return "Verify the earlier lost deal’s Slack qualification and original setter.";
  if (proof === checkHistory) return "Check the earlier lost deal for payments, outstanding tasks or other calls.";
  if (typeof proof === "string") return proof;
  return { deal, proof, call, fact, summary: { dealId: deal._id, lostAt, canceledAt: call?.canceledAt } };
}

export async function slotIssue(ctx: QueryCtx, s: Pick<Scope, "conn" | "setup">, closerId: Id<"users">, start: number, end: number,
  elapsed?: true, replacing?: Id<"meetings">, budget = createLiveReadState()) {
  const { tenantId } = s.conn;
  const busy = "Another call or a pending calendar change may overlap this slot. Check the closer’s schedule.";
  const incomplete = "Magnus couldn’t check the closer’s full schedule for overlap. Review it before importing.";
  // Past calls without a recorded result can still be scheduled. Keep a
  // byte limit and scan the full range since a long call can span days.
  const statuses = elapsed ? ["scheduled", "held", "no_show"] as const : ["scheduled"] as const;
  const perStatus = 2 * 1024 * 1024;
  for (const status of statuses) {
    const calls = await readLiveQueryRows(ctx.db.query("meetings")
      .withIndex("by_tenantId_and_assignedCloserId_and_status_and_scheduledAt", (q) =>
        q.eq("tenantId", tenantId).eq("assignedCloserId", closerId).eq("status", status)
          .lt("scheduledAt", end)), 1024, budget, Math.min(budget.bytesRead + perStatus, 2 * perStatus));
    if (calls.capped || calls.rows.some((m) =>
      !Number.isFinite(m.scheduledAt) || !Number.isFinite(m.durationMinutes) || m.durationMinutes <= 0))
      return incomplete;
    if (calls.rows.some((m) => m._id !== replacing && m.scheduledAt + m.durationMinutes * 60_000 > start)) return busy;
  }
  for (const state of ["sending", "uncertain"] as const) {
    const commands = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_state", (q) => q.eq("tenantId", tenantId).eq("state", state)), 100);
    if (commands.capped) return incomplete;
    if (commands.rows.some((c) => {
      if (c.operation === "cancel" || (c.start !== undefined && c.start >= end) ||
          (c.end !== undefined && c.end <= start)) return false;
      const host = s.setup.hosts.find((h) => h.memberId === c.hostId);
      return !host || host.userId === closerId;
    })) return busy;
  }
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

// Use the same point in time as recordDealCreation. Keep the event IDs on
// the server so the postcondition can verify the exact sources of credit.
async function newDealCredit(ctx: QueryCtx, lead: Lead, createdAt: number) {
  const person = { tenantId: lead.tenantId, leadId: lead._id };
  const { firstTouch } = await computePersonTouches(ctx, { ...person, atOrBefore: createdAt });
  const capture = await captureCredit(ctx, { tenantId: lead.tenantId, firstTouch });
  const respark = await resparkCredit(ctx, { ...person, createdAt });
  const leadGen: LeadGen[] = [];
  if (capture) leadGen.push(capture.source);
  if (respark) leadGen.push(respark.source);
  return leadGen;
}

export async function verifiedCredit(ctx: QueryCtx, call: Doc<"meetings">, plan: CreditPlan) {
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("dealAttributions")
    .withIndex("by_tenantId_and_opportunityId_and_role", (q) =>
      q.eq("tenantId", call.tenantId).eq("opportunityId", call.opportunityId)), 20);
  if (capped || rows.length !== plan.retained.length + plan.leadGen.length + 1) return false;
  return rows.some((r) => r.meetingId === call._id && r.role === "closer" &&
      (!plan.closerMemberId || r.teamMemberId === plan.closerMemberId) &&
      r.source.kind === "booking_closer" && r.source.userId === call.assignedCloserId) &&
    plan.retained.every((old) => rows.some((r) => r._id === old._id && JSON.stringify(r) === JSON.stringify(old))) &&
    plan.leadGen.every((source) => rows.some((r) => !r.meetingId && r.role === "lead_gen" &&
      r.source.kind === source.kind && r.source.eventId === source.eventId && r.source.workerId === source.workerId &&
      (source.kind === "capture" ? r.source.kind === "capture" && r.source.prospectId === source.prospectId
        : r.source.kind === "respark" && r.source.itemId === source.itemId)));
}

function originalTerms(proof: OriginalProof, {
  row: assignment, copies, hasPriorSetup, assignmentNotes, exclusion, routeDigest,
}: Candidate) {
  const [{ row, event }, ...later] = proof.events;
  const p = row.proposal;
  // A queued generic retry can replace a different hold with a person
  // review. Without the original reason we cannot certify that handoff.
  if (row.reviewedAt !== undefined || row.reviewedBy ||
      (row.reason !== OUTSIDE_BOOKING_WINDOW && row.reason !== CHANGED_ROUTE)) return;
  if (!p || p.requiresOwner || p.fromId || p.before !== undefined || p.status !== "scheduled" ||
      p.after !== assignment.start || p.afterHost !== assignment.host ||
      event.actor?.type !== "prospect" || event.booking.bookedById !== null ||
      later.some(({ row }) => row.reviewedBy || row.reviewedAt !== undefined || row.proposal || row.identityKey))
    return;
  const missingCloser = !p.afterCloser || p.afterCloser === "No closer mapped";
  const missingProgram = !p.program || p.program === "Unmapped program";
  if ((!missingCloser && p.afterCloser !== assignment.closer) ||
      (!missingProgram && p.program !== assignment.program)) return;
  return {
    revisions: proof.events.map(({ row }) => row.revision),
    copies: copies.length,
    currentAssignment: !hasPriorSetup || missingCloser || missingProgram || !!assignmentNotes?.length,
    ...(assignmentNotes?.length ? { assignmentNotes } : {}),
    ...(exclusion ? { tracked: true as const } : {}),
    ...(routeDigest ? { legacyRoute: true as const } : {}),
    ...(proof.elapsed ? { elapsed: true as const } : {}),
  };
}

async function personContext(ctx: QueryCtx, s: Scope, b: CalvanaBooking, lead: Lead, handle: string) {
  const { tenantId } = s.conn;
  const leadId = lead._id;
  const bookedAt = b.bookedAt;
  if (!bookedAt || !b.prospect || lead.tenantId !== tenantId || lead.status !== "active" ||
      lead.mergedIntoLeadId || lead._creationTime >= bookedAt) return { issue: checkIdentity };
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
    .withIndex("by_tenantId_and_leadId_and_createdAt", (q) =>
      q.eq("tenantId", tenantId).eq("leadId", leadId)).order("desc").take(3);
  if (deals.length > 2 || lead.lifecycleStage === "customer" || lead.lifecycleStage === "showed" ||
      (lead.lifecycleStageMovedBackAt && lead.lifecycleStageMovedBackAt >= bookedAt)) return { issue: checkHistory };
  return { aliases, prospect, submission, deals };
}

async function competingBookings(ctx: QueryCtx, s: Scope, b: CalvanaBooking, lead: Lead,
  aliases: Doc<"leadIdentifiers">[], own: Id<"calvanaReceipts"> | undefined, others?: ScheduleCheck | null) {
  const { tenantId } = s.conn;
  if (!b.prospect) return { issue: checkIdentity };
  const keys = new Set(["prospect:" + b.prospect.id]);
  for (const entry of [b.prospect, lead]) {
    const email = entry.email && normalizeEmail(entry.email);
    if (email && !isPlaceholderEmail(email)) keys.add("email:" + email);
    const phone = entry.phone && normalizePhone(entry.phone);
    if (phone) keys.add("phone:" + phone);
  }
  for (const a of aliases) keys.add(a.type + ":" + a.value);
  for (const key of keys) {
    if (key.startsWith("email:") && await queued(ctx, tenantId, key.slice(6), undefined, own) ||
        key.startsWith("phone:") && await queued(ctx, tenantId, undefined, key.slice(6), own))
      return { issue: "Resolve the pending booking for this person first." };
  }
  const forms: FormCheck[] = [];
  const waiting = await competingCreate(ctx, s.conn, b.id, keys, forms);
  if (waiting) return { issue: waiting };
  if (others === null) return { issue: checkSchedule };
  if (others && forms.some((f) => !others.checked.includes(f.version))) return { issue: checkReceipts };
  if (others?.contacts.some((key) => keys.has(key)))
    return { issue: "Another Calvana booking shares this person’s contact details. Compare both calls." };
  return { forms };
}

// This decision disposes of one verified history. It cannot be passed to
// either booking writer and never selects a new closer, program or deal.
export async function reviewCancellation(
  ctx: QueryCtx, s: Scope, b: CalvanaBooking, lead: Lead, handle: string,
  capture: Doc<"leadGenSubmissions"> | undefined, proof: CancellationProof, others?: ScheduleCheck | null,
) {
  const { tenantId } = s.conn;
  const { bookedAt } = b;
  const [{ row }, ...updates] = proof.events;
  const proposal = row.proposal;
  if (!bookedAt || bookedAt >= s.cutover || b.status !== "cancelled" || row.reason !== OUTSIDE_BOOKING_WINDOW ||
      !proposal || proposal.requiresOwner !== false || proposal.before !== undefined || proposal.fromId ||
      proposal.status !== "scheduled" || proposal.after !== b.startAt || (proposal.afterHost && proposal.afterHost !== b.host?.name) ||
      proof.events.some(({ row }) => row.reviewedAt !== undefined || row.reviewedBy || row.identityKey) ||
      updates.some(({ row }) => row.proposal || row.reason))
    return { issue: "Check the original hold and the cancellation in the Inbox." };
  if (!capture || capture.tenantId !== tenantId || capture._creationTime >= bookedAt ||
      capture.submittedAt >= bookedAt || capture.voidedAt !== undefined) return { issue: checkIdentity };
  if (await outstandingCreate(ctx, tenantId) || await ctx.db.query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("providerBookingId", b.id)).first())
    return { issue: "Resolve the outstanding staff booking request first." };
  const route = s.setup.forms.find((f) => f.formId === b.form?.id);
  const identity = await personIssue(ctx, s.conn, b, route, lead._id);
  if (identity) return { issue: identity };
  const person = await personContext(ctx, s, b, lead, handle);
  if (!person.deals) return { issue: person.issue };
  const [deal] = person.deals;
  if (person.deals.length !== 1 || lead.disposition !== "open" || deal.stage !== "qualified" || deal.outcome !== "open" ||
      await ctx.db.query("meetings").withIndex("by_opportunityId", (q) => q.eq("opportunityId", deal._id)).first())
    return { issue: "Check the open Slack qualification for another call or a later decision." };
  const slack = await qualification(ctx, deal, handle, bookedAt);
  if (typeof slack === "string") return { issue: slack };
  if (others && !others.cancellation) return { issue: checkSchedule };
  const matches = await competingBookings(ctx, s, b, lead, person.aliases.rows, row._id, others);
  if (!matches.forms) return { issue: matches.issue };
  const key = await sha256Hex(JSON.stringify([
    "canceled-before-import-v1", s.actor, s.version, s.conn._id, s.conn.approvedAt, s.cutover, s.setup, proof.digest,
    lead, person.aliases.rows, handle, capture, deal, slack, person.prospect, person.submission,
    matches.forms.map((f) => f.version),
  ]));
  return { consent: { key, canceledAt: proof.canceledAt }, forms: matches.forms, proof };
}

// Only run after the individual comparison has resolved one person and found
// no conflicting evidence. Run again with fresh provider data in the write.
export async function reviewBooking(
  ctx: QueryCtx, s: Scope, b: CalvanaBooking, lead: Lead, handle: string,
  capture: Doc<"leadGenSubmissions"> | undefined, others?: ScheduleCheck | null, proof?: OriginalProof,
  legacy?: "inspect" | LegacyProof,
): Promise<Decision> {
  const { tenantId } = s.conn;
  const leadId = lead._id;
  const bookedAt = b.bookedAt;
  if (!bookedAt || !b.prospect || lead.tenantId !== tenantId || lead.status !== "active" ||
      lead.mergedIntoLeadId || lead._creationTime >= bookedAt) return { issue: checkIdentity };
  const candidate = await assess(ctx, s, b, { leadId, proof });
  if (!candidate?.row.key) return { issue: candidate?.row.issue ?? checkHistory };
  const original = proof && originalTerms(proof, candidate);
  if (proof && !original)
    return { issue: "Check the original review, who placed this booking and the saved assignment in the Inbox." };
  const person = await personContext(ctx, s, b, lead, handle);
  if (!person.deals) return { issue: person.issue };
  const { aliases, prospect, submission, deals } = person;
  const deal = deals[0]?.outcome === "open" ? deals[0] : undefined;
  const older = deals[deal ? 1 : 0];
  // Original events can only confirm a single existing Slack qualification.
  if (proof && (!deal || older)) return { issue: checkSlack };
  if (candidate.exclusion && deal?.utmParams)
    return { issue: "Check the existing deal’s campaign before importing this invitation." };
  if (!deal && deals.length > 1) return { issue: checkHistory };
  const attemptAt = Math.min(bookedAt, deal?.createdAt ?? bookedAt, deal?.qualifiedBy?.submittedAt ?? bookedAt);
  const prior = older && await priorLoss(ctx, older, handle, attemptAt, !!legacy && !deal && !proof);
  if (typeof prior === "string") return { issue: prior };
  const reopens = !!prior && !deal && lead.disposition === "unresponsive" && lead.dispositionSource === "system" &&
    lead.dispositionSetAt !== undefined && lead.dispositionSetAt < bookedAt;
  if (!reopens && lead.disposition !== "open")
    return { issue: "Check this person’s disposition in Magnus before importing." };
  const closerId = s.setup.hosts.find((h) => h.memberId === b.host?.id)?.userId;
  if (!closerId || !b.startAt || !b.endAt) return { issue: checkSchedule };
  const clash = await slotIssue(ctx, s, closerId, b.startAt, b.endAt, proof?.elapsed);
  if (clash) return { issue: clash };
  if (proof?.elapsed && !await fitsOutcomeQueue(ctx, tenantId, closerId, b.startAt))
    return { issue: "This call would fall outside the assigned closer’s outcome queue. Review the earlier calls first." };
  if (deal && (deal.stage !== "qualified" || (deal.assignedCloserId && deal.assignedCloserId !== closerId) ||
      await ctx.db.query("meetings").withIndex("by_opportunityId", (q) => q.eq("opportunityId", deal._id)).first()))
    return { issue: checkHistory };
  const slack = deal && await qualification(ctx, deal, handle, bookedAt);
  if (typeof slack === "string") return { issue: slack };
  if (!deal && !prior && (!capture || capture._creationTime >= bookedAt)) return { issue: checkIdentity };
  const programId = s.setup.calendars.find((c) => c.calendarId === b.calendar?.id)?.programId;
  try {
    const selected = await targetDeal(ctx, tenantId, leadId, programId ?? undefined, bookedAt);
    if (selected?._id !== deal?._id) return { issue: checkHistory };
  } catch (error) {
    if (rejectedBooking(error)) return { issue: checkHistory };
    throw error;
  }

  const collision = await competingBookings(ctx, s, b, lead, aliases.rows, proof?.events[0].row._id, others);
  if (!collision.forms) return { issue: collision.issue };
  const { forms } = collision;
  if (others && (others.cancellation || others.elapsed !== proof?.elapsed)) return { issue: checkSchedule };
  if (others && others.routeDigest !== candidate.routeDigest) return { issue: routeIssue };

  // A missing fact never authorizes a join. Only a verified cancellation
  // on the sole earlier loss can support opening a separate new deal.
  let confirmed: LegacyProof | undefined;
  if (prior?.call && !prior.fact) {
    const result = await verifyLegacyLoss(ctx, s.actor.userId, b, lead, prior.deal, prior.call,
      legacy === "inspect" ? undefined : legacy);
    if (typeof result === "string") return { issue: result };
    if ("invitation" in result) return { issue: legacyIssue, invitation: result.invitation, forms };
    confirmed = result.evidence;
  } else if (legacy && legacy !== "inspect") {
    return { issue: legacyIssue };
  }
  // Bind the complete approved identity and exact qualification, not just
  // the booking ID. The shared candidate key includes setup, actor and copies.
  const leadGen = deal ? [] : await newDealCredit(ctx, lead, bookedAt);
  const key = await sha256Hex(JSON.stringify([
    proof ? [candidate.exclusion ? "reviewed-campaign-v1" : "reviewed-original-v2", proof.digest, original] :
      confirmed ? ["legacy-cancellation", confirmed] : "reviewed-copy",
    candidate.row.key, lead, aliases.rows, handle, capture, deal, slack, prospect, submission, prior, leadGen,
  ]));
  return {
    candidate, forms, proof, credit: { retained: slack?.credit ?? [], leadGen,
      closerMemberId: candidate.exclusion?.closerMemberId },
    consent: { key, target: deal ? "qualified" : "new", dealId: deal?._id,
      prior: confirmed ? { ...prior!.summary, providerCanceledAt: confirmed.providerCanceledAt } : prior?.summary,
      reopens, leadGen: leadGen.map((r) => r.kind), original },
  };
}
