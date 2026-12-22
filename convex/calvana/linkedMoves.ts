import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { computeLatestActivityAt } from "../lib/opportunityActivity";
import { evidence } from "./bookings";
import { canonical } from "./cancellation";
import type { CalvanaEvent } from "./events";
import type { LinkedState } from "./linkedHistory";
import { slotIssue } from "./reviewed";
import { sameSlot } from "./sync";
import type { scope } from "./upcoming";

type Scope = Awaited<ReturnType<typeof scope>>;
type Change = Extract<CalvanaEvent, { kind: "booking" }>;
type Move = {
  revision: number; from: number; to: number; at: number; hostChanged: boolean;
  closerId: Id<"users">; teamMemberId: Id<"teamMembers">;
};
export type Replacement = { id: Id<"meetings">; move: Move };

const checkMove = "Verify the previous and replacement slots, hosts and confirmations in Calvana.";
const checkHost = "Check that each host belongs to this calendar and has one active, assigned closer.";

// The sequence and each raw delta have already been checked against the
// event log. Prove the corresponding CRM slots before offering a move.
export async function reviewedMoves(
  ctx: QueryCtx, s: Pick<Scope, "conn" | "setup">, state: Pick<LinkedState, "meeting" | "lead">,
  changes: Change[], retainAssignment = false,
) {
  const moves = await verifyMoves(ctx, s, state, changes, retainAssignment);
  if (typeof moves === "string") return moves;
  if ((moves.at(-1)?.to ?? state.meeting.scheduledAt) <= Date.now())
    return "The replacement call has started. Check its attendance and result.";
  return moves;
}

// Only called after the two recorded moves, intervening join and full
// final attendance have been verified. Both slots are already in the past.
export async function inspectJoinedMoves(
  ctx: QueryCtx, s: Pick<Scope, "conn" | "setup">, state: LinkedState, changes: Change[],
) {
  if (changes.length !== 6 || changes[0].type !== "booking.rescheduled" ||
      changes[1].type !== "booking.host_joined" || changes[2].type !== "booking.rescheduled" ||
      changes[5].type !== "booking.outcome_recorded" || changes[5].booking.attendance !== "conducted")
    return checkMove;
  return verifyMoves(ctx, s, state, changes.slice(0, 3), false, createLiveReadState());
}

async function verifyMoves(
  ctx: QueryCtx, s: Pick<Scope, "conn" | "setup">, state: Pick<LinkedState, "meeting" | "lead">,
  changes: Change[], retainAssignment: boolean, budget?: ReturnType<typeof createLiveReadState>,
) {
  const { meeting, lead } = state;
  if (lead.disposition === "not_a_fit" ||
      (lead.disposition === "unresponsive" && lead.dispositionSource === "system"))
    return "Check this person’s current disposition before moving the call.";
  const { tenantId, catalog } = s.conn;
  const calendar = catalog.calendars.find((c) => c.id === meeting.calvanaCalendarId);
  const moves: Move[] = [];
  let from = meeting.scheduledAt;
  const length = meeting.durationMinutes * 60_000;
  const originalHost = meeting.calvanaHostId;
  for (const { booking: b, actor, type, previous, timestamp, revision } of changes) {
    const host = b.host?.id;
    if (!host || !originalHost || !b.startAt || !b.endAt || b.endAt - b.startAt !== length ||
        (b.submissionId ?? undefined) !== meeting.calvanaSubmissionId) return checkMove;
    if (changes.length > 1 && (actor?.memberId !== originalHost || host !== originalHost))
      return checkMove;
    if (type === "booking.host_joined") {
      if (moves.length !== 1 || b.startAt !== from || timestamp < moves[0].at) return checkMove;
      continue;
    }
    const hostChanged = host !== originalHost;
    if (type !== "booking.rescheduled" || previous?.startAt !== from || previous.endAt !== from + length ||
        (previous.host?.id ?? host) !== originalHost || b.startAt === meeting.scheduledAt ||
        (hostChanged ? actor?.type !== "prospect" || !meeting.calvanaConfirmed || b.confirmation?.confirmed !== false
          : actor?.type !== "member" || b.confirmation?.confirmed !== meeting.calvanaConfirmed))
      return checkMove;
    const members = catalog.members.filter((m) => m.id === host);
    const assigned = s.setup.hosts.filter((m) => m.memberId === host);
    const retained = retainAssignment && !hostChanged && changes.length === 1 && actor?.memberId === host;
    if (!calendar?.active || (!retained && !calendar.hosts.includes(host)) || members.length !== 1 ||
        !members[0].active || !members[0].takesCalls || assigned.length !== 1) return checkHost;
    const closer = await ctx.db.get("users", assigned[0].userId);
    if (closer?.tenantId !== tenantId || !closer.isActive || closer.deletedAt || closer.role !== "closer" ||
        closer.invitationStatus === "pending" || hostChanged !== (closer._id !== meeting.assignedCloserId) ||
        !closer.teamMemberId || (await ctx.db.get("teamMembers", closer.teamMemberId))?.tenantId !== tenantId)
      return checkHost;
    const issue = await slotIssue(ctx, s, closer._id, b.startAt, b.endAt,
      b.startAt <= Date.now() ? true : undefined, meeting._id, budget);
    if (issue) return issue;
    moves.push({ revision, from, to: b.startAt, at: timestamp, hostChanged,
      closerId: closer._id, teamMemberId: closer.teamMemberId });
    from = b.startAt;
  }
  return moves;
}

function answerContents(rows: Doc<"meetingFormResponses">[]) {
  return canonical(rows.map(({ _id, _creationTime, meetingId, ...a }) => canonical(a)).sort());
}

// Check each replacement while it is current. The next move may cancel it.
export async function verifyReplacement(
  ctx: QueryCtx, original: Doc<"meetings">, previousId: Id<"meetings">, replacement: Replacement,
  event: Change, receivedAt: number, saved: Doc<"meetingFormResponses">[],
) {
  const { id, move } = replacement;
  const previous = await ctx.db.get("meetings", previousId);
  const m = await ctx.db.get("meetings", id);
  const expected = evidence(event.booking, receivedAt);
  if (!previous || previous.status !== "canceled" || previous.canceledAt !== move.at ||
      previous.calvanaCancellationLoss || previous.scheduledAt !== move.from ||
      !m || m.tenantId !== original.tenantId || m.opportunityId !== original.opportunityId ||
      m.rescheduledFromMeetingId !== previousId || m.createdAt !== move.at || m.status !== "scheduled" ||
      m.bookingProvider !== "calvana" || !sameSlot(m, event.booking) || m.assignedCloserId !== move.closerId ||
      m.calvanaSubmissionId !== original.calvanaSubmissionId || m.calvanaTimeZone !== original.calvanaTimeZone ||
      m.calvanaConfirmed !== expected.calvanaConfirmed || m.calvanaFree !== expected.calvanaFree ||
      canonical(m.calvanaEvidence) !== canonical(expected.calvanaEvidence) ||
      m.bookingProgramMappingStatus !== original.bookingProgramMappingStatus ||
      m.bookingProgramId !== original.bookingProgramId || m.bookingProgramName !== original.bookingProgramName ||
      m.utmParams || m.utmTruncated || m.attributionResolution !== "none") return false;
  const answers = await readLiveQueryRows(ctx.db.query("meetingFormResponses")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", id)), 50, createLiveReadState(ctx));
  return !answers.capped && answerContents(answers.rows) === answerContents(saved);
}

// Only the activity timestamp and the denormalized meeting references move.
export function sameMovedDeal(
  state: Pick<LinkedState, "meeting" | "deal">, updated: Doc<"opportunities">, replacements: Replacement[],
) {
  const { deal, meeting } = state;
  // A canceled slot can still be later than the current appointment.
  // Keep the latest reference across all statuses, as the projection does.
  const expected = { ...deal, latestMeetingId: deal.latestMeetingId ?? meeting._id,
    latestMeetingAt: deal.latestMeetingAt ?? meeting.scheduledAt };
  for (const { id, move } of replacements) {
    expected.updatedAt = Math.max(expected.updatedAt, move.at);
    expected.nextMeetingId = id;
    expected.nextMeetingAt = move.to;
    if (move.to >= expected.latestMeetingAt) {
      expected.latestMeetingId = id;
      expected.latestMeetingAt = move.to;
    }
  }
  expected.latestActivityAt = computeLatestActivityAt(expected);
  return canonical(expected) === canonical(updated);
}
