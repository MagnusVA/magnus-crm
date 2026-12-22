import type { Doc, Id } from "../_generated/dataModel";
import { ConvexError } from "convex/values";
import { emitDomainEvent } from "./domainEvents";
import type { MutationCtx, QueryCtx } from "../_generated/server";

type Reader = Pick<QueryCtx, "db">;

/** HTTP booking snapshots have no revision. An audited repair can account for
 * already received events, but must never advance the signed revision. */
export function currentSlot(state: Doc<"calvanaObjects">) {
  return (
    !state.linkedConflict && !state.driftReceiptId && !state.transferReceiptId &&
    (state.applied === state.observed || state.reviewedThrough === state.observed)
  );
}

/** Serialize a result with signed changes that have arrived but have not yet
 * moved the meeting. An earlier slot of a moved booking can never qualify. */
export async function invitationCurrent(ctx: Reader, meeting: Doc<"meetings">) {
  const id = meeting.calvanaBookingId;
  if (!id) return meeting.bookingProvider !== "calvana";
  const state = await ctx.db
    .query("calvanaObjects")
    .withIndex("by_tenantId_and_subjectId", (q) => q.eq("tenantId", meeting.tenantId).eq("subjectId", id))
    .unique();
  return state?.meetingId === meeting._id && currentSlot(state);
}

/** Reads an index range in the same transaction as the stage change. This
 * serializes a new booking with a simultaneous cancellation or no-show. */
export async function hasOtherScheduledCall(ctx: Reader, meeting: Doc<"meetings">) {
  const live = await ctx.db
    .query("meetings")
    .withIndex("by_opportunityId_and_status_and_scheduledAt", (q) =>
      q.eq("opportunityId", meeting.opportunityId).eq("status", "scheduled"),
    )
    .take(2);
  return live.some((m) => m._id !== meeting._id && m.tenantId === meeting.tenantId);
}

/** Multi-provider deals must not change owners through the local-only absence wizard. */
export async function hasCalvanaInvitation(ctx: Reader, opportunityId: Id<"opportunities">) {
  return !!(await ctx.db
    .query("meetings")
    .withIndex("by_opportunityId_and_status_and_bookingProvider", (q) =>
      q.eq("opportunityId", opportunityId).eq("status", "scheduled").eq("bookingProvider", "calvana"),
    )
    .first());
}

export async function hasPayment(ctx: Reader, opportunityId: Id<"opportunities">) {
  return Boolean(
    await ctx.db
      .query("paymentRecords")
      .withIndex("by_opportunityId_and_recordedAt", (q) => q.eq("opportunityId", opportunityId))
      .first(),
  );
}

export async function hasPendingWork(ctx: Reader, opportunityId: Id<"opportunities">) {
  return Boolean(
    await ctx.db
      .query("followUps")
      .withIndex("by_opportunityId_and_status_and_reason", (q) =>
        q.eq("opportunityId", opportunityId).eq("status", "pending"),
      )
      .first(),
  );
}

export async function hasHeldProgress(ctx: Reader, opportunityId: Id<"opportunities">) {
  return Boolean(
    await ctx.db
      .query("meetings")
      .withIndex("by_opportunityId_and_status_and_scheduledAt", (q) =>
        q.eq("opportunityId", opportunityId).eq("status", "held"),
      )
      .first(),
  );
}

/** A no-show can have a return link while another invitation keeps the
 * deal booked. Never reopen a resolved task or share the sibling's link. */
export async function canReturnToOpenDeal(ctx: Reader, deal: Doc<"opportunities">, meeting: Doc<"meetings">) {
  if (
    !meeting.noShowKeptOpen ||
    meeting.status !== "no_show" ||
    deal.stage !== "booked" ||
    deal.outcome !== "open" ||
    deal.tenantId !== meeting.tenantId ||
    deal._id !== meeting.opportunityId ||
    deal.assignedCloserId !== meeting.assignedCloserId
  )
    return false;
  const tasks = await ctx.db
    .query("followUps")
    .withIndex("by_opportunityId_and_status_and_reason", (q) =>
      q.eq("opportunityId", deal._id).eq("status", "pending"),
    )
    .take(65);
  if (tasks.length > 64 || tasks.some((t) => t.sourceMeetingId === meeting._id)) return false;
  if (
    await ctx.db
      .query("meetings")
      .withIndex("by_rescheduledFromMeetingId", (q) => q.eq("rescheduledFromMeetingId", meeting._id))
      .first()
  )
    return false;
  return !(await hasPayment(ctx, deal._id));
}

/** A held call that generated a follow-up is history, not competing work on
 * that follow-up. Preserve a result recorded while both slots were live. */
export async function heldWhileBooked(ctx: Reader, meeting: Doc<"meetings">) {
  const held = await ctx.db
    .query("meetings")
    .withIndex("by_opportunityId_and_status_and_scheduledAt", (q) =>
      q.eq("opportunityId", meeting.opportunityId).eq("status", "held"),
    )
    .order("desc")
    .take(65);
  return (
    held.length > 64 ||
    held.some((m) => m._id !== meeting._id && (m.heldMarkedAt ?? m.scheduledAt) >= meeting.createdAt)
  );
}

/** A single missed appointment can't erase another result, task or sale. */
export async function protectsDeal(ctx: Reader, meeting: Doc<"meetings">) {
  if ((await hasOtherScheduledCall(ctx, meeting)) || (await hasPayment(ctx, meeting.opportunityId)))
    return true;
  // Pre-migration Calendly drafts had neither a source call nor a stage
  // change. Keep the established no-show and rebooking flow for those drafts.
  const work = await ctx.db
    .query("followUps")
    .withIndex("by_opportunityId_and_status_and_reason", (q) =>
      q.eq("opportunityId", meeting.opportunityId).eq("status", "pending"),
    )
    .take(65);
  return (
    work.length > 64 ||
    work.some(
      (t) =>
        t.type === "manual_reminder" ||
        !!t.sourceMeetingId ||
        !!t.calvanaFormId ||
        meeting.bookingProvider === "calvana",
    ) ||
    (await heldWhileBooked(ctx, meeting))
  );
}

export async function checkOtherCalls(
  ctx: Reader,
  deal: Doc<"opportunities">,
  meeting: Doc<"meetings"> | null,
) {
  const live = await ctx.db
    .query("meetings")
    .withIndex("by_opportunityId_and_status_and_scheduledAt", (q) =>
      q.eq("opportunityId", deal._id).eq("status", "scheduled"),
    )
    .take(2);
  if (live.length > 1 || (meeting && live.some((m) => m._id !== meeting._id))) {
    throw new ConvexError("Resolve the other scheduled call before closing this deal.");
  }
}

/** A win ends the open sales requests on this deal. The payment's own task
 * will be completed by its writer. Other appointments stay on the calendar. */
export async function expireSalesTasks(
  ctx: MutationCtx,
  deal: Doc<"opportunities">,
  actor: Id<"users">,
  at: number,
  except?: Id<"followUps">,
) {
  const tasks = await ctx.db
    .query("followUps")
    .withIndex("by_opportunityId_and_status_and_reason", (q) =>
      q.eq("opportunityId", deal._id).eq("status", "pending"),
    )
    .take(65);
  if (tasks.length > 64) throw new ConvexError("Review the open tasks before closing this deal.");
  for (const task of tasks) {
    if (task.tenantId !== deal.tenantId) throw new Error("Invalid linked task.");
    if (task._id === except) continue;
    await ctx.db.patch("followUps", task._id, { status: "expired" });
    await emitDomainEvent(ctx, {
      tenantId: deal.tenantId,
      entityType: "followUp",
      entityId: task._id,
      eventType: "followUp.expired",
      source: "system",
      actorUserId: actor,
      fromStatus: "pending",
      toStatus: "expired",
      reason: "deal_won",
      occurredAt: at,
    });
  }
}
