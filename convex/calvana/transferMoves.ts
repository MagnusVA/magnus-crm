import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { attributionsForMeeting, bookingCloserOf } from "../lib/attribution/dealAttributions";
import { currentSlot, hasOtherScheduledCall, hasPendingWork } from "../lib/bookingSlots";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { applySlot } from "./apply";
import { canonical } from "./cancellation";
import type { CalvanaEvent } from "./events";
import { recordApplied } from "./inbox";
import { reviewedMoves, sameMovedDeal, verifyReplacement } from "./linkedMoves";
import { hasRoom } from "./linkedReview";
import type { TransferState } from "./transferHistory";

type Connection = Doc<"calvanaConnections">;
type Change = Extract<CalvanaEvent, { kind: "booking" }>;

// The worker has matched this one sealed event to a time-only transition
// from the verified slot, the current invitation and an empty log tail.
export async function prepareMove(
  ctx: QueryCtx, conn: Connection, state: TransferState, event: Change, invitation: string, delivery: string,
) {
  const { meeting: m, deal, lead, queue: [row] } = state;
  const { booking: b } = event;
  const setup = conn.mappings;
  if (!setup || event.type !== "booking.rescheduled" || event.actor?.type !== "member" ||
      event.actor.memberId !== m.calvanaHostId || b.host?.id !== m.calvanaHostId ||
      event.timestamp >= m.scheduledAt || event.timestamp <= state.anchor.occurredAt ||
      b.calendar?.id !== m.calvanaCalendarId || b.form?.id !== m.calvanaFormId ||
      b.prospect?.id !== m.calvanaProspectId || b.timezone !== m.calvanaTimeZone ||
      m.utmParams || m.utmTruncated || m.attributionResolution !== "none" || m.fathomLink ||
      m.bookingProgramMappingStatus !== "mapped" || !m.bookingProgramId ||
      deal.stage !== "booked" || deal.outcome !== "open" || deal.paymentReceivedAt || deal.soldProgramId ||
      deal.potentialDuplicateLeadId || lead.status === "merged" ||
      state.commands.some(c => c.state !== "failed") ||
      await hasOtherScheduledCall(ctx, m) || await hasPendingWork(ctx, deal._id) ||
      await ctx.db.query("callRecordings").withIndex("by_meetingId", q => q.eq("meetingId", m._id)).first()) return;
  const [mapped, other] = setup.calendars.filter(c => c.calendarId === m.calvanaCalendarId);
  const program = await ctx.db.get("tenantPrograms", m.bookingProgramId);
  if (!mapped || other || mapped.programId !== m.bookingProgramId || program?.tenantId !== conn.tenantId ||
      program.archivedAt || (b.form && !setup.forms.some(f => f.formId === b.form?.id))) return;
  const moves = await reviewedMoves(ctx, { conn, setup }, state, [event], true);
  if (typeof moves === "string" || moves.length !== 1 || moves[0].hostChanged) return;
  const answers = await readLiveQueryRows(ctx.db.query("meetingFormResponses")
    .withIndex("by_meetingId", q => q.eq("meetingId", m._id)), 50);
  if (answers.capped || answers.rows.some(r => r.tenantId !== conn.tenantId || r.leadId !== lead._id ||
      r.opportunityId !== deal._id)) return;
  return { row, event, invitation, delivery, move: moves[0], answers: answers.rows };
}

type VerifiedMove = NonNullable<Awaited<ReturnType<typeof prepareMove>>>;

// Keep the original review and every existing credit row. The replacement
// gets its own ordinary booking credit, and no new acquisition attribution.
export async function finishMove(
  ctx: MutationCtx, conn: Connection, state: TransferState, replacement: VerifiedMove, covered: boolean,
) {
  const { row, event, invitation, delivery, move, answers } = replacement;
  const { obj, stamp, anchor, meeting, deal, lead, credits, copy } = state;
  if (row.state !== "held") return;
  const audit = { stamp, anchor: anchor._id, verifiedAt: Date.now(), priorState: row.state };
  const result = await applySlot(ctx, conn, obj, row, event, undefined, false, {
    storedAnswers: answers, verifiedAssignment: move.closerId,
  });
  const id = result.meetingId;
  if (!id || result.ignored || result.deleted || result.leadId !== lead._id ||
      !await verifyReplacement(ctx, meeting, meeting._id, { id, move }, event, row.receivedAt, answers))
    throw new Error("The replacement no longer matches this Calvana move.");
  await recordApplied(ctx, obj, row, result);
  await ctx.db.patch("calvanaReceipts", row._id, {
    reason: undefined, transferAudit: { ...audit, invitation },
    protectedDelivery: { kind: "transfer", providerId: row.eventId, revision: row.revision, digest: delivery },
  });
  if (copy) await ctx.db.patch("calvanaReceipts", copy._id, {
    state: "ignored", transferAudit: audit, coveredBy: covered ? row._id : undefined,
    reason: covered ? "Verified against the matching Calvana time change." :
      "The verified current time superseded this earlier schedule copy.",
  });
  await ctx.db.patch("calvanaObjects", obj._id, {
    transferAttempt: undefined, driftReceiptId: undefined, transferThrough: row.revision,
    checkedAt: Math.max(obj.checkedAt ?? 0, audit.verifiedAt),
  });
  const cursor = await ctx.db.get("calvanaObjects", obj._id);
  const updated = await ctx.db.get("opportunities", deal._id);
  const next = await ctx.db.get("meetings", id);
  const newCredits = await attributionsForMeeting(ctx, conn.tenantId, id);
  const credit = next && bookingCloserOf(next, newCredits);
  // The normal meeting-created event advances the person's latest touch.
  // All profile fields and first-touch attribution must stay unchanged.
  const person = await ctx.db.get("leads", lead._id);
  if (!cursor || cursor.meetingId !== id || cursor.applied !== row.revision || !currentSlot(cursor) ||
      canonical(cursor.linkedReview ?? null) !== canonical(obj.linkedReview ?? null) ||
      !updated || !sameMovedDeal(state, updated, [{ id, move }]) ||
      !person || canonical(person) !== canonical({ ...lead, lastTouch: person.lastTouch, latestTouch: person.latestTouch }) ||
      canonical(await attributionsForMeeting(ctx, conn.tenantId, meeting._id)) !== canonical(credits) ||
      newCredits.length !== 1 || credit?.userId !== move.closerId || credit.teamMemberId !== move.teamMemberId ||
      !await hasRoom(ctx)) throw new Error("Calvana move verification changed during application.");
}
