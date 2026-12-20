import { invitationCurrent } from "./bookingSlots";
import { ownsMeeting } from "./outcomeEligibility";
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { awaitsCallResult, describeDealState } from "../opportunities/dealGuards";
import { isMissedMeetingLoss } from "../opportunities/dealState";
import { emitDomainEvent } from "./domainEvents";
import { patchMeetingLifecycle } from "./meetingLifecycle";
import { rejectRequest } from "./observability/errors";
import { transitionOpportunity } from "./opportunityActivity";
import type { CoreActor } from "./outcomeCores";
import {
  confirmedRecordingOf,
  isMissedMeetingStatus,
  type MissedMeetingStatus,
} from "./outcomeEligibility";

// A result recorded on a missed meeting that has a confirmed recording
// (CONTEXT.md, "Recording"). The meeting is canceled or no-show, but the
// recording shows the call happened, so a person records its payment, loss or
// follow-up from the meeting's outcome bar. The correction here runs first
// inside that outcome mutation: it puts the meeting back where a result can
// be recorded, reopens a deal the miss closed, and the mutation then records
// the result through completeMeetingForOutcome, all in one transaction, so
// the meeting never rests at `scheduled` and a replayed Calendly cancel finds
// it held. Web only: the agent tools call the outcome cores, never this.

/** The status the card saw, which the mutation refuses if it changed. */
export const expectedMissedStatusValidator = v.optional(
  v.union(v.literal("canceled"), v.literal("no_show")),
);

export type MissedResultRefusal = {
  code: string;
  message: string;
  /** The meeting that took this one's slot, when the slot moved. */
  replacementMeetingId?: Id<"meetings">;
};

const ROLES = new Set(["closer", "tenant_master", "tenant_admin"]);

/**
 * Why a result can't be recorded on this missed meeting, or null when it
 * can. Reads the meeting and the deal as they are now; `actor` and
 * `expectedStatus` add the caller's checks. A meeting that isn't missed, or
 * has no confirmed recording, is refused here too.
 */
export async function missedResultRefusal(
  ctx: QueryCtx | MutationCtx,
  args: {
    meeting: Doc<"meetings">;
    opportunity: Doc<"opportunities">;
    actor?: Pick<CoreActor, "userId" | "role">;
    expectedStatus?: MissedMeetingStatus;
  },
): Promise<MissedResultRefusal | null> {
  const { meeting, opportunity, actor } = args;
  if (actor) {
    if (!ROLES.has(actor.role)) {
      return { code: "missed_result.role", message: "This action isn't available for your role." };
    }
    if (actor.role === "closer" && !ownsMeeting(meeting, opportunity, actor.userId)) {
      return { code: "missed_result.not_yours", message: "Not your meeting." };
    }
  }
  if (args.expectedStatus !== undefined && meeting.status !== args.expectedStatus) {
    return {
      code: "missed_result.changed",
      message: `This call changed since you opened it (now: ${statusWords(meeting.status)}). Reload the page and try again.`,
    };
  }
  if (!isMissedMeetingStatus(meeting.status)) {
    return {
      code: "missed_result.not_missed",
      message: `This call isn't marked canceled or no-show (now: ${statusWords(meeting.status)}).`,
    };
  }
  if ((await confirmedRecordingOf(ctx, meeting)) === null) {
    return {
      code: "missed_result.no_recording",
      message: "This call has no confirmed recording, so it stays marked missed.",
    };
  }

  // A moved slot: the person rebooked, and the new meeting holds the call.
  const replacement = await ctx.db
    .query("meetings")
    .withIndex("by_rescheduledFromMeetingId", (q) => q.eq("rescheduledFromMeetingId", meeting._id))
    .first();
  if (replacement && replacement.tenantId === meeting.tenantId) {
    return {
      code: "missed_result.moved",
      message: "This call was moved to a new time. Record the result on the new meeting.",
      replacementMeetingId: replacement._id,
    };
  }
  const { calendlyEventUri, calendlyInviteeUri } = meeting;
  if (meeting.status === "canceled" && calendlyEventUri && calendlyInviteeUri) {
    const fact = await ctx.db
      .query("calendlyBookingFacts")
      .withIndex("by_tenantId_and_eventUri_and_inviteeUri", (q) =>
        q
          .eq("tenantId", meeting.tenantId)
          .eq("eventUri", calendlyEventUri)
          .eq("inviteeUri", calendlyInviteeUri),
      )
      .unique();
    if (fact?.rescheduled === true) {
      return {
        code: "missed_result.moved",
        message: "This call was moved to a new time in Calendly. Record the result on the new meeting.",
      };
    }
  }

  // A newer booking on the deal holds the deal's next call.
  const newest = await ctx.db
    .query("meetings")
    .withIndex("by_opportunityId", (q) => q.eq("opportunityId", opportunity._id))
    .order("desc")
    .first();
  if (newest && newest._id !== meeting._id) {
    return {
      code: "missed_result.newer_booking",
      message: "The deal has a newer booking, so this call's result can't be recorded here.",
    };
  }
  const payment = await ctx.db
    .query("paymentRecords")
    .withIndex("by_opportunityId_and_recordedAt", (q) => q.eq("opportunityId", opportunity._id))
    .first();
  if (payment) {
    return {
      code: "missed_result.has_payment",
      message: "The deal already has a payment, so this call's result can't be recorded here.",
    };
  }

  if (!await dealTakesResult(ctx, meeting, opportunity)) {
    return {
      code: "missed_result.deal_moved",
      message: `The deal has moved on since this call (now: ${describeDealState(opportunity)}), so its result can't be recorded here.`,
    };
  }
  return null;
}

/**
 * Whether the deal is where this call left it: awaiting the call's result
 * with this meeting as its current booking, or closed lost by this meeting's
 * own miss (the system's loss, at the time of the cancellation or no-show).
 */
async function dealTakesResult(ctx: QueryCtx, meeting: Doc<"meetings">, opportunity: Doc<"opportunities">) {
  if (meeting.bookingProvider === "calvana") {
    // A bring-forward can leave the later, canceled slot as latestMeetingId.
    // A mixed deal may also still carry an unrelated Calendly event URI.
    if (!(await invitationCurrent(ctx, meeting))) return false;
  } else {
    const currentBooking =
      (meeting.calendlyEventUri !== undefined && opportunity.calendlyEventUri === meeting.calendlyEventUri) ||
      (!opportunity.calendlyEventUri && opportunity.latestMeetingId === meeting._id);
    if (!currentBooking) return false;
  }
  if (awaitsCallResult(opportunity)) return true;
  return closedByThisMiss(meeting, opportunity);
}

export function closedByThisMiss(meeting: Doc<"meetings">, opportunity: Doc<"opportunities">): boolean {
  const loss = isMissedMeetingLoss(opportunity);
  if (loss === null || loss !== meeting.status) return false;
  const missedAt = meeting.status === "canceled" ? meeting.canceledAt : meeting.noShowMarkedAt;
  return missedAt !== undefined && opportunity.lostAt === missedAt;
}

function statusWords(status: Doc<"meetings">["status"]): string {
  switch (status) {
    case "scheduled":
      return "scheduled";
    case "held":
      return "held";
    case "canceled":
      return "canceled";
    case "no_show":
      return "no-show";
  }
}

/**
 * The correction core. Runs first inside a web outcome mutation when the card
 * sent the missed status it saw; with no `expectedStatus` it does nothing and
 * the mutation behaves as it always did. Refuses with a reason a person can
 * read. Otherwise it reopens a deal this meeting's miss closed, to Booked,
 * and puts the meeting back where `completeMeetingForOutcome` can mark it
 * held. The caller records the result in the same transaction, then passes
 * the returned correction to `assertMissedResultRecorded`.
 */
export async function correctMissedMeetingForResult(
  ctx: MutationCtx,
  actor: CoreActor,
  args: {
    opportunityId: Id<"opportunities">;
    meetingId?: Id<"meetings">;
    expectedStatus?: MissedMeetingStatus;
  },
): Promise<MissedCorrection | null> {
  if (args.expectedStatus === undefined) return null;
  if (!args.meetingId) {
    throw rejectRequest("missed_result.no_meeting", "Choose the call whose result this is.");
  }
  const meeting = await ctx.db.get("meetings", args.meetingId);
  if (!meeting || meeting.tenantId !== actor.tenantId || meeting.opportunityId !== args.opportunityId) {
    throw new Error("Meeting does not belong to this opportunity");
  }
  const opportunity = await ctx.db.get("opportunities", meeting.opportunityId);
  if (!opportunity || opportunity.tenantId !== actor.tenantId) {
    throw new Error("Opportunity not found");
  }
  const refusal = await missedResultRefusal(ctx, {
    meeting,
    opportunity,
    actor,
    expectedStatus: args.expectedStatus,
  });
  if (refusal) {
    throw rejectRequest(refusal.code, refusal.message, {
      meetingId: meeting._id,
      opportunityId: opportunity._id,
      ...(refusal.replacementMeetingId ? { replacementMeetingId: refusal.replacementMeetingId } : {}),
    });
  }
  const recording = await confirmedRecordingOf(ctx, meeting);
  const source = actor.role === "closer" ? "closer" : "admin";
  const now = Date.now();
  const missedStatus = meeting.status as MissedMeetingStatus;

  await reopenMissedMeetingForResult(ctx, meeting, {
    actorUserId: actor.userId,
    source,
    recordingId: recording?._id,
    occurredAt: now,
  });
  if (closedByThisMiss(meeting, opportunity)) {
    // Closed lost (canceled or no-show) -> Booked: the call happened, and the
    // result the caller records next closes or moves the deal.
    await transitionOpportunity(ctx, opportunity._id, {
      to: { stage: "booked" },
      fields: {
        updatedAt: now,
        ...(missedStatus === "canceled" ? { cancellationReason: undefined } : {}),
      },
      exception: missedStatus === "canceled" ? "canceled_call_recorded" : "no_show_call_recorded",
      source,
      actorUserId: actor.userId,
      metadata: { meetingId: meeting._id },
      occurredAt: now,
    });
  }
  return { meetingId: meeting._id };
}

/** A correction made in this transaction, whose result must mark the meeting held. */
export type MissedCorrection = { meetingId: Id<"meetings"> };

/**
 * Throws, and so rolls the whole save back, unless the outcome that ran
 * after the correction marked the meeting held: a corrected meeting never
 * rests at `scheduled`.
 */
export async function assertMissedResultRecorded(
  ctx: MutationCtx,
  correction: MissedCorrection | null,
): Promise<void> {
  if (!correction) return;
  const meeting = await ctx.db.get("meetings", correction.meetingId);
  if (meeting?.status !== "held") {
    throw new Error("A corrected missed meeting must be recorded held in the same save");
  }
}

/**
 * The one step from a missed meeting back to one a result can be recorded
 * on. Only `correctMissedMeetingForResult` calls it, and the outcome it runs
 * inside marks the meeting held through `completeMeetingForOutcome` before
 * the transaction ends. `patchMeetingLifecycle` keeps the meeting aggregate,
 * the call types, the deal's meeting refs and the meeting projections in step.
 */
async function reopenMissedMeetingForResult(
  ctx: MutationCtx,
  meeting: Doc<"meetings">,
  by: {
    actorUserId: Id<"users">;
    source: "closer" | "admin";
    recordingId?: Id<"callRecordings">;
    occurredAt: number;
  },
): Promise<void> {
  if (!isMissedMeetingStatus(meeting.status)) {
    throw new Error(`Cannot correct a meeting that isn't missed (current: ${meeting.status})`);
  }
  await patchMeetingLifecycle(ctx, meeting._id, {
    status: "scheduled",
    canceledAt: undefined,
    noShowMarkedAt: undefined,
    noShowReason: undefined,
    noShowNote: undefined,
    noShowMarkedByUserId: undefined,
    noShowSource: undefined,
  });
  await emitDomainEvent(ctx, {
    tenantId: meeting.tenantId,
    entityType: "meeting",
    entityId: meeting._id,
    eventType: "meeting.missed_corrected",
    source: by.source,
    actorUserId: by.actorUserId,
    fromStatus: meeting.status,
    toStatus: "held",
    metadata: {
      opportunityId: meeting.opportunityId,
      ...(by.recordingId ? { recordingId: by.recordingId } : {}),
      ...(meeting.canceledAt !== undefined ? { canceledAt: meeting.canceledAt } : {}),
      ...(meeting.noShowMarkedAt !== undefined ? { noShowMarkedAt: meeting.noShowMarkedAt } : {}),
      ...(meeting.noShowSource !== undefined ? { noShowSource: meeting.noShowSource } : {}),
    },
    occurredAt: by.occurredAt,
  });
}
