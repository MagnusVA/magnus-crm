import { patchMeetingLifecycle } from "../lib/meetingLifecycle";
import { ConvexError, v } from "convex/values";
import { hasCalvanaInvitation, hasOtherScheduledCall, hasPayment, hasPendingWork } from "../lib/bookingSlots";
import type { Doc, Id } from "../_generated/dataModel";
import { mutation } from "../_generated/server";
import { recordCloserReassignment } from "../lib/attribution/dealAttributions";
import { emitDomainEvent } from "../lib/domainEvents";
import { log } from "../lib/observability/log";
import { updateOpportunityMeetingRefs } from "../lib/opportunityMeetingRefs";
import { syncOpportunityMeetingsAssignedCloser } from "../lib/syncOpportunityMeetingsAssignedCloser";
import {
  missedMeetingLoss,
  patchOpportunityLifecycle,
  transitionOpportunity,
} from "../lib/opportunityActivity";
import {
  getEffectiveRange,
  isMeetingInRange,
  validateCloser,
} from "../lib/unavailabilityValidation";
import { canCancelForUnavailability, describeDealState } from "../opportunities/dealGuards";
import { requireTenantUser } from "../requireTenantUser";
import {
  buildCloserSchedulesForDate,
  type CloserSchedule,
  getReasonLabel,
} from "./shared";

const BUFFER_MINUTES = 15;
const CALVANA_HANDOFF = "Manage this invitation through Calvana so both hosts receive the change.";
const BUFFER_MS = BUFFER_MINUTES * 60 * 1000;

function isSlotFree(
  schedule: CloserSchedule,
  meetingStart: number,
  meetingDuration: number,
): boolean {
  if (!schedule.isAvailable) {
    return false;
  }

  const meetingEnd = meetingStart + meetingDuration * 60 * 1000;

  for (const blockedRange of schedule.blockedRanges) {
    if (
      meetingStart < blockedRange.rangeEnd &&
      meetingEnd > blockedRange.rangeStart
    ) {
      return false;
    }
  }

  for (const existingMeeting of schedule.meetings) {
    const existingEnd =
      existingMeeting.scheduledAt + existingMeeting.durationMinutes * 60 * 1000;
    const conflictStart = existingMeeting.scheduledAt - BUFFER_MS;
    const conflictEnd = existingEnd + BUFFER_MS;

    if (meetingStart < conflictEnd && meetingEnd > conflictStart) {
      return false;
    }
  }

  return true;
}

function computeScore(
  schedule: CloserSchedule,
  meetingStart: number,
  meetingDuration: number,
): number {
  const baseScore = Math.max(0, 100 - schedule.meetingsToday * 10);
  const meetingEnd = meetingStart + meetingDuration * 60 * 1000;
  let minGap = Number.POSITIVE_INFINITY;

  for (const existingMeeting of schedule.meetings) {
    const existingEnd =
      existingMeeting.scheduledAt + existingMeeting.durationMinutes * 60 * 1000;
    const gapBefore = existingMeeting.scheduledAt - meetingEnd;
    const gapAfter = meetingStart - existingEnd;
    const gap =
      gapBefore >= 0
        ? gapBefore
        : gapAfter >= 0
          ? gapAfter
          : Number.POSITIVE_INFINITY;

    if (gap < minGap) {
      minGap = gap;
    }
  }

  const gapBonus =
    minGap === Number.POSITIVE_INFINITY
      ? 20
      : Math.min(20, Math.floor(minGap / BUFFER_MS) * 5);

  return baseScore + gapBonus;
}

export const autoDistributeMeetings = mutation({
  args: {
    unavailabilityId: v.id("closerUnavailability"),
    meetingIds: v.array(v.id("meetings")),
    candidateCloserIds: v.array(v.id("users")),
  },
  handler: async (ctx, args) => {
    const { userId, tenantId } = await requireTenantUser(ctx, [
      "tenant_master",
      "tenant_admin",
    ]);

    const unavailability = await ctx.db.get("closerUnavailability", args.unavailabilityId);
    if (!unavailability || unavailability.tenantId !== tenantId) {
      throw new Error("Unavailability record not found");
    }

    const candidateCloserIds = [
      ...new Set(
        args.candidateCloserIds.filter(
          (closerId) => closerId !== unavailability.closerId,
        ),
      ),
    ];

    const schedules = await buildCloserSchedulesForDate(ctx, {
      tenantId,
      date: unavailability.date,
      closerIds: candidateCloserIds,
    });

    const meetingsToAssign: Array<{
      meetingId: (typeof args.meetingIds)[number];
      meetingDoc: Doc<"meetings">;
      opportunityId: Id<"opportunities">;
      scheduledAt: number;
      durationMinutes: number;
      fromCloserId: Id<"users">;
    }> = [];
    const unassigned: Array<{
      meetingId: Id<"meetings">;
      reason: string;
    }> = [];

    for (const meetingId of [...new Set(args.meetingIds)]) {
      const meeting = await ctx.db.get("meetings", meetingId);
      if (!meeting || meeting.tenantId !== tenantId) {
        unassigned.push({
          meetingId,
          reason: "Meeting not found",
        });
        continue;
      }

      if (meeting.status !== "scheduled") {
        unassigned.push({
          meetingId,
          reason: `Meeting is already ${meeting.status}`,
        });
        continue;
      }

      const opportunity = await ctx.db.get("opportunities", meeting.opportunityId);
      if (!opportunity || opportunity.tenantId !== tenantId) {
        unassigned.push({
          meetingId,
          reason: "Opportunity not found",
        });
        continue;
      }

      if (meeting.bookingProvider === "calvana" || await hasCalvanaInvitation(ctx, opportunity._id)) {
        unassigned.push({ meetingId, reason: CALVANA_HANDOFF });
        continue;
      }

      if (!opportunity.assignedCloserId) {
        unassigned.push({
          meetingId,
          reason: "Meeting has no assigned closer",
        });
        continue;
      }

      if (opportunity.assignedCloserId !== unavailability.closerId) {
        unassigned.push({
          meetingId,
          reason: "Meeting is no longer assigned to the unavailable closer",
        });
        continue;
      }

      meetingsToAssign.push({
        meetingId,
        meetingDoc: meeting,
        opportunityId: meeting.opportunityId,
        scheduledAt: meeting.scheduledAt,
        durationMinutes: meeting.durationMinutes,
        fromCloserId: opportunity.assignedCloserId,
      });
    }

    meetingsToAssign.sort((a, b) => a.scheduledAt - b.scheduledAt);

    const assigned: Array<{
      meetingId: Id<"meetings">;
      toCloserId: Id<"users">;
      toCloserName: string;
    }> = [];
    const now = Date.now();
    const reasonLabel = getReasonLabel(unavailability.reason);

    for (const meeting of meetingsToAssign) {
      let bestCandidate: CloserSchedule | null = null;
      let bestScore = Number.NEGATIVE_INFINITY;

      for (const schedule of schedules.values()) {
        if (
          !isSlotFree(schedule, meeting.scheduledAt, meeting.durationMinutes)
        ) {
          continue;
        }

        const score = computeScore(
          schedule,
          meeting.scheduledAt,
          meeting.durationMinutes,
        );

        if (score > bestScore) {
          bestCandidate = schedule;
          bestScore = score;
        }
      }

      if (!bestCandidate) {
        unassigned.push({
          meetingId: meeting.meetingId,
          reason: "No available closer with a free time slot",
        });
        continue;
      }

      const oldOpportunity = await ctx.db.get("opportunities", meeting.opportunityId);
      if (!oldOpportunity || oldOpportunity.tenantId !== tenantId) {
        unassigned.push({
          meetingId: meeting.meetingId,
          reason: "Opportunity not found during reassignment",
        });
        continue;
      }

      await patchOpportunityLifecycle(ctx, meeting.opportunityId, {
        assignedCloserId: bestCandidate.closerId,
        updatedAt: now,
      });
      await syncOpportunityMeetingsAssignedCloser(
        ctx,
        meeting.opportunityId,
        bestCandidate.closerId,
      );
      await ctx.db.patch("meetings", meeting.meetingId, {
        reassignedFromCloserId: meeting.fromCloserId,
      });
      await ctx.db.insert("meetingReassignments", {
        tenantId,
        meetingId: meeting.meetingId,
        opportunityId: meeting.opportunityId,
        fromCloserId: meeting.fromCloserId,
        toCloserId: bestCandidate.closerId,
        reason: `${reasonLabel} - auto-distributed`,
        unavailabilityId: args.unavailabilityId,
        reassignedByUserId: userId,
        reassignedAt: now,
      });
      await recordCloserReassignment(ctx, {
        tenantId,
        opportunityId: meeting.opportunityId,
        meeting: meeting.meetingDoc,
        toUserId: bestCandidate.closerId,
        fromUserId: meeting.fromCloserId,
        at: now,
      });
      await emitDomainEvent(ctx, {
        tenantId,
        entityType: "opportunity",
        entityId: meeting.opportunityId,
        eventType: "opportunity.reassigned",
        source: "admin",
        actorUserId: userId,
        metadata: {
          fromCloserId: meeting.fromCloserId,
          toCloserId: bestCandidate.closerId,
          meetingId: meeting.meetingId,
          unavailabilityId: args.unavailabilityId,
          mode: "auto_distributed",
        },
        occurredAt: now,
      });

      bestCandidate.meetings.push({
        meetingId: meeting.meetingId,
        opportunityId: meeting.opportunityId,
        scheduledAt: meeting.scheduledAt,
        durationMinutes: meeting.durationMinutes,
        leadName: undefined,
      });
      bestCandidate.meetingsToday += 1;

      assigned.push({
        meetingId: meeting.meetingId,
        toCloserId: bestCandidate.closerId,
        toCloserName: bestCandidate.closerName,
      });
    }

    // Each reassigned deal has its `opportunity.reassigned` event; this line
    // records the run.
    log.info("unavailability.redistribution.auto_distributed", {
      tenantId,
      unavailabilityId: args.unavailabilityId,
      fromCloserId: unavailability.closerId,
      requestedCount: args.meetingIds.length,
      candidateCount: candidateCloserIds.length,
      eligibleCount: meetingsToAssign.length,
      assignedCount: assigned.length,
      unassignedCount: unassigned.length,
    });

    return { assigned, unassigned };
  },
});

export const manuallyResolveMeeting = mutation({
  args: {
    meetingId: v.id("meetings"),
    unavailabilityId: v.id("closerUnavailability"),
    action: v.union(v.literal("assign"), v.literal("cancel")),
    targetCloserId: v.optional(v.id("users")),
  },
  handler: async (ctx, args) => {
    const { userId, tenantId } = await requireTenantUser(ctx, [
      "tenant_master",
      "tenant_admin",
    ]);

    const meeting = await ctx.db.get("meetings", args.meetingId);
    if (!meeting || meeting.tenantId !== tenantId) {
      throw new Error("Meeting not found");
    }

    const opportunity = await ctx.db.get("opportunities", meeting.opportunityId);
    if (!opportunity || opportunity.tenantId !== tenantId) {
      throw new Error("Opportunity not found");
    }

    const unavailability = await ctx.db.get("closerUnavailability", args.unavailabilityId);
    if (!unavailability || unavailability.tenantId !== tenantId) {
      throw new Error("Unavailability record not found");
    }

    const now = Date.now();
    const reasonLabel = getReasonLabel(unavailability.reason);

    if (meeting.bookingProvider === "calvana") throw new ConvexError(CALVANA_HANDOFF);

    if (args.action === "assign") {
      if (await hasCalvanaInvitation(ctx, opportunity._id)) {
        throw new ConvexError("Resolve this deal's other Calvana invitations before moving the deal.");
      }
      if (meeting.status !== "scheduled") {
        throw new Error(
          `Only scheduled meetings can be reassigned (current: ${meeting.status})`,
        );
      }

      if (opportunity.assignedCloserId !== unavailability.closerId) {
        throw new Error("Meeting is no longer assigned to the unavailable closer");
      }

      if (!args.targetCloserId) {
        throw new Error("targetCloserId is required for assign action");
      }

      if (args.targetCloserId === unavailability.closerId) {
        throw new Error("Cannot assign to the unavailable closer");
      }

      const targetCloser = await validateCloser(
        ctx,
        args.targetCloserId,
        tenantId,
      );

      const targetDayUnavailability = await ctx.db
        .query("closerUnavailability")
        .withIndex("by_closerId_and_date", (q) =>
          q.eq("closerId", targetCloser._id).eq("date", unavailability.date),
        )
        .first();

      if (targetDayUnavailability) {
        const { rangeStart, rangeEnd } =
          getEffectiveRange(targetDayUnavailability);
        if (
          targetDayUnavailability.isFullDay ||
          isMeetingInRange(meeting.scheduledAt, rangeStart, rangeEnd)
        ) {
          throw new Error("Target closer is unavailable during this meeting");
        }
      }

      await patchOpportunityLifecycle(ctx, opportunity._id, {
        assignedCloserId: targetCloser._id,
        updatedAt: now,
      });
      await syncOpportunityMeetingsAssignedCloser(
        ctx,
        opportunity._id,
        targetCloser._id,
      );
      await ctx.db.patch("meetings", args.meetingId, {
        reassignedFromCloserId: unavailability.closerId,
      });
      await ctx.db.insert("meetingReassignments", {
        tenantId,
        meetingId: args.meetingId,
        opportunityId: opportunity._id,
        fromCloserId: unavailability.closerId,
        toCloserId: targetCloser._id,
        reason: `${reasonLabel} - manually assigned`,
        unavailabilityId: args.unavailabilityId,
        reassignedByUserId: userId,
        reassignedAt: now,
      });
      await recordCloserReassignment(ctx, {
        tenantId,
        opportunityId: opportunity._id,
        meeting,
        toUserId: targetCloser._id,
        fromUserId: unavailability.closerId,
        at: now,
      });
      await emitDomainEvent(ctx, {
        tenantId,
        entityType: "opportunity",
        entityId: opportunity._id,
        eventType: "opportunity.reassigned",
        source: "admin",
        actorUserId: userId,
        metadata: {
          fromCloserId: unavailability.closerId,
          toCloserId: targetCloser._id,
          meetingId: args.meetingId,
          unavailabilityId: args.unavailabilityId,
          mode: "manually_assigned",
        },
        occurredAt: now,
      });

      log.info("unavailability.redistribution.manual_assigned", {
        tenantId,
        unavailabilityId: args.unavailabilityId,
        meetingId: args.meetingId,
        opportunityId: opportunity._id,
        fromCloserId: unavailability.closerId,
        toCloserId: targetCloser._id,
      });

      return {
        action: "assigned" as const,
        targetCloserName: targetCloser.fullName ?? targetCloser.email,
      };
    }

    if (meeting.status !== "scheduled" && meeting.status !== "canceled") {
      throw new Error(
        `Only scheduled meetings can be canceled from redistribution (current: ${meeting.status})`,
      );
    }

    if (
      meeting.status !== "canceled" &&
      opportunity.assignedCloserId !== unavailability.closerId
    ) {
      throw new Error("Meeting is no longer assigned to the unavailable closer");
    }

    if (meeting.status !== "canceled") {
      await patchMeetingLifecycle(ctx, args.meetingId, { status: "canceled" });
      await updateOpportunityMeetingRefs(ctx, opportunity._id);
    }

    // The deal closes only from Booked or Call held; any other deal, one a
    // cancellation already closed among them, stays where it is.
    const cancelsDeal = canCancelForUnavailability(opportunity) &&
      !await hasOtherScheduledCall(ctx, meeting) &&
      !await hasPayment(ctx, opportunity._id) && !await hasPendingWork(ctx, opportunity._id);
    const cancellationReason = `Canceled due to closer unavailability (${reasonLabel})`;
    const cancellationFields = {
      cancellationReason,
      canceledBy: "admin_unavailability_resolution",
      updatedAt: now,
    };
    if (cancelsDeal) {
      // Booked or Call held -> Closed lost, with the reason `canceled`: the
      // system's loss, whichever admin resolved the unavailability.
      await transitionOpportunity(ctx, opportunity._id, {
        to: { stage: "closed", outcome: "lost" },
        fields: { ...cancellationFields, ...missedMeetingLoss("canceled", now) },
        source: "admin",
        actorUserId: userId,
        reason: cancellationReason,
        occurredAt: now,
      });
    } else {
      await patchOpportunityLifecycle(ctx, opportunity._id, cancellationFields);
    }

    log.info("unavailability.redistribution.manual_canceled", {
      tenantId,
      unavailabilityId: args.unavailabilityId,
      meetingId: args.meetingId,
      opportunityId: opportunity._id,
      meetingAlreadyCanceled: meeting.status === "canceled",
      previousDealState: describeDealState(opportunity),
      dealCanceled: cancelsDeal,
    });

    return { action: "canceled" as const };
  },
});
