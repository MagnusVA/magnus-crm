import { blockBooking } from "../pipeline/blocked";
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, mutation } from "../_generated/server";
import { completeMeetingForOutcome } from "../lib/meetingOutcomeCompletion";
import { assertCanRecordMeetingOutcome } from "../lib/outcomeEligibility";
import {
  assertMissedResultRecorded,
  correctMissedMeetingForResult,
  expectedMissedStatusValidator,
} from "../lib/missedMeetingResult";
import { transitionOpportunity } from "../lib/opportunityActivity";
import { canStartFollowUp, describeDealState } from "../opportunities/dealGuards";
import { requireTenantUser } from "../requireTenantUser";
import { emitDomainEvent } from "../lib/domainEvents";
import { expireUnfinishedFollowUp } from "../lib/activeFollowUp";
import {
  landFollowUp,
  resolveFollowUpStart,
  type FollowUpStart,
} from "../lib/followUpStart";
import {
  assertCoreRole,
  personalCalendarMissing,
  provenanceMetadata,
  toCheckResult,
  WEB,
  type CheckResult,
  type CoreActor,
  type Provenance,
} from "../lib/outcomeCores";
import { queueSecondOpinion } from "../secondOpinion/trigger";
import { fromSuggestionValidator, type FromSuggestion } from "../callInsights/validators";
import {
  markSuggestionUsed,
  resolveSuggestionRef,
} from "../callInsights/suggest/state";

/**
 * OUTCOME MUTATION CONTRACT
 *
 * Meeting-driven follow-up outcomes now close the scheduled meeting through
 * completeMeetingForOutcome. Reminder-only flows stay opportunity-only unless
 * a caller supplies an explicit meeting id.
 */

/**
 * Create a scheduling-link follow-up and move the deal to Follow-up, in one
 * transaction. Called by the createFollowUp action after Calendly returned
 * the single-use link; the action checked the caller, and this checks the
 * deal again, since it may have moved while Calendly answered.
 */
export const createFollowUpRecord = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    opportunityId: v.id("opportunities"),
    leadId: v.id("leads"),
    closerId: v.id("users"),
    schedulingLinkUrl: v.string(),
    reason: v.union(
      v.literal("closer_initiated"),
      v.literal("cancellation_follow_up"),
      v.literal("no_show_follow_up"),
    ),
  },
  handler: async (ctx, args) => {
    const opportunity = await ctx.db.get("opportunities", args.opportunityId);
    if (!opportunity || opportunity.tenantId !== args.tenantId) {
      throw new Error("Opportunity not found");
    }
    if (!canStartFollowUp(opportunity)) {
      throw new Error(
        `Cannot schedule follow-up: the deal is "${describeDealState(opportunity)}". ` +
          `Only a deal awaiting its call's result, or one a missed meeting closed, supports follow-ups.`
      );
    }

    const now = Date.now();
    const id = await ctx.db.insert("followUps", {
      tenantId: args.tenantId,
      opportunityId: args.opportunityId,
      leadId: args.leadId,
      closerId: args.closerId,
      type: "scheduling_link",
      schedulingLinkUrl: args.schedulingLinkUrl,
      reason: args.reason,
      status: "pending",
      createdAt: now,
      createdByUserId: args.closerId,
      createdSource: "closer",
    });
    await emitDomainEvent(ctx, {
      tenantId: args.tenantId,
      entityType: "followUp",
      entityId: id,
      eventType: "followUp.created",
      source: "system",
      actorUserId: args.closerId,
      toStatus: "pending",
      metadata: {
        type: "scheduling_link",
        opportunityId: args.opportunityId,
      },
      occurredAt: now,
    });
    // Booked or Call held -> Follow-up, or a missed meeting's Closed lost ->
    // Follow-up, which only the exception allows.
    await transitionOpportunity(ctx, args.opportunityId, {
      to: { stage: "follow_up" },
      fields: { updatedAt: now },
      exception: "missed_meeting_next_step",
      source: "system",
      actorUserId: args.closerId,
      occurredAt: now,
    });
    return id;
  },
});

/**
 * Mark a follow-up as booked (called when pipeline detects the follow-up booking).
 * This could be wired into the invitee.created handler in Phase 3.
 */
export const markFollowUpBooked = internalMutation({
  args: { opportunityId: v.id("opportunities"), calendlyEventUri: v.string(), occurredAt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { opportunityId, calendlyEventUri, occurredAt }) => {
    const opportunity = await ctx.db.get("opportunities", opportunityId);
    if (!opportunity) throw new Error("Opportunity not found");
    const rows = await ctx.db.query("followUps").withIndex("by_opportunityId_and_status_and_reason", q => q.eq("opportunityId", opportunityId).eq("status", "pending")).take(65);
    if (rows.length > 64) blockBooking("follow_up_history_requires_review");
    if (rows.some(r => r.tenantId !== opportunity.tenantId)) throw new Error("Follow-up tenant mismatch");
    const eligible = rows.filter(r => r.type !== "manual_reminder");
    if (eligible.length > 1) blockBooking("ambiguous_follow_up");
    const followUp = eligible[0];
    if (!followUp) return null;
    const bookedAt = occurredAt ?? Date.now();
    if (followUp.createdAt > bookedAt) blockBooking("historical_booking_requires_review");
    await ctx.db.patch("followUps", followUp._id, { status: "booked", calendlyEventUri, bookedAt });
    await emitDomainEvent(ctx, { tenantId: opportunity.tenantId, entityType: "followUp", entityId: followUp._id,
      eventType: "followUp.booked", source: "pipeline", fromStatus: "pending", toStatus: "booked", occurredAt: bookedAt });
    return null;
  },
});

/**
 * Generate a scheduling link for the person to book their next call, and
 * move the deal to Follow-up at once. From the meeting page's outcome
 * (`meetingId` given) the call is marked held too, as every other outcome
 * does. The link stays pending until a booking through it moves the deal on
 * to Booked (pipeline/inviteeCreated.ts), or the closer cancels it or marks
 * the deal lost from the task page (closer/linkTaskOutcomes.ts).
 */
export const createSchedulingLinkFollowUp = mutation({
  args: {
    opportunityId: v.id("opportunities"),
    meetingId: v.optional(v.id("meetings")),
    fromSuggestion: v.optional(fromSuggestionValidator),
    expectedStatus: expectedMissedStatusValidator,
  },
  handler: async (ctx, { opportunityId, meetingId, fromSuggestion, expectedStatus }) => {
    const actor = await requireTenantUser(ctx, ["closer"]);
    const { userId, tenantId, role } = actor;
    const correction = await correctMissedMeetingForResult(ctx, actor, {
      opportunityId,
      meetingId,
      expectedStatus,
    });

    const now = Date.now();
    const user = await ctx.db.get("users", userId);
    if (!user) {
      throw new Error("User not found");
    }
    if (!user.personalEventTypeUri) {
      throw personalCalendarMissing();
    }

    const opportunity = await ctx.db.get("opportunities", opportunityId);
    if (!opportunity || opportunity.tenantId !== tenantId) {
      throw new Error("Opportunity not found");
    }
    if (opportunity.assignedCloserId !== userId) {
      throw new Error("Not your opportunity");
    }
    const meeting = meetingId ? await ctx.db.get("meetings", meetingId) : null;
    if (
      meetingId &&
      (!meeting ||
        meeting.tenantId !== tenantId ||
        meeting.opportunityId !== opportunityId)
    ) {
      throw new Error("Meeting does not belong to this opportunity");
    }
    // A second Generate (a double click, another tab) finds the deal at
    // Follow-up with this link open and is refused here, so a deal never
    // holds two pending links from one dialog.
    const start = await resolveFollowUpStart(ctx, opportunity, meeting, "Cannot schedule follow-up");
    if (meeting) {
      assertCanRecordMeetingOutcome({
        meeting,
        opportunity,
        userId,
        role,
        now,
      });
    }

    const suggestion = fromSuggestion && meeting
      ? await resolveSuggestionRef(ctx, {
          tenantId,
          meetingId: meeting._id,
          ref: fromSuggestion,
        }).catch(() => null)
      : null;

    const followUpId = await ctx.db.insert("followUps", {
      tenantId,
      opportunityId,
      leadId: opportunity.leadId,
      closerId: userId,
      type: "scheduling_link",
      reason: "closer_initiated",
      status: "pending",
      ...(meeting ? { sourceMeetingId: meeting._id } : {}),
      createdAt: now,
      createdByUserId: userId,
      createdSource: "closer",
    });

    let schedulingLinkUrl: string;
    try {
      const bookingUrl = new URL(user.personalEventTypeUri);
      bookingUrl.searchParams.set("utm_source", "ptdom");
      bookingUrl.searchParams.set("utm_medium", "follow_up");
      bookingUrl.searchParams.set("utm_campaign", opportunityId);
      bookingUrl.searchParams.set("utm_content", followUpId);
      bookingUrl.searchParams.set("utm_term", userId);
      schedulingLinkUrl = bookingUrl.toString();
    } catch {
      throw new Error("Personal calendar URL is invalid");
    }

    await ctx.db.patch("followUps", followUpId, {
      schedulingLinkUrl,
    });
    await emitDomainEvent(ctx, {
      tenantId,
      entityType: "followUp",
      entityId: followUpId,
      eventType: "followUp.created",
      source: "closer",
      actorUserId: userId,
      toStatus: "pending",
      metadata: {
        type: "scheduling_link",
        opportunityId,
      },
      occurredAt: now,
    });

    // The meeting page keeps the dialog mounted while the deal moves
    // underneath it (outcome-section.tsx), so the closer still sees and
    // copies the link.
    await landFollowUp(ctx, opportunityId, start, {
      source: "closer",
      actorUserId: userId,
      occurredAt: now,
    });
    if (meeting) {
      await completeMeetingForOutcome(ctx, {
        meetingId: meeting._id,
        opportunityId: opportunity._id,
        toMeetingStatus: "held",
        recordedAt: now,
      });
    }

    if (suggestion) {
      await markSuggestionUsed(ctx, {
        state: suggestion,
        userId,
        changedFields: fromSuggestion?.changedFields,
      }).catch(() => undefined);
    }
    await assertMissedResultRecorded(ctx, correction);

    return { schedulingLinkUrl, followUpId };
  },
});

/**
 * Cancel a follow-up the closer started but never finished: a pending
 * scheduling link or manual reminder on one of their deals that never moved to
 * Follow-up. Generating a link moves the deal at once now, so this is the
 * meeting page's fallback for links left behind before that change, or any
 * other odd state; cancelling brings the outcome buttons back.
 */
export const cancelPendingFollowUp = mutation({
  args: {
    followUpId: v.id("followUps"),
  },
  returns: v.null(),
  handler: async (ctx, { followUpId }) => {
    const { userId, tenantId } = await requireTenantUser(ctx, ["closer"]);

    const followUp = await ctx.db.get("followUps", followUpId);
    if (!followUp || followUp.tenantId !== tenantId) {
      throw new Error("Follow-up not found");
    }
    const opportunity = await ctx.db.get("opportunities", followUp.opportunityId);
    if (!opportunity || opportunity.tenantId !== tenantId) {
      throw new Error("Opportunity not found");
    }
    if (opportunity.assignedCloserId !== userId) {
      throw new Error("Not your opportunity");
    }

    await expireUnfinishedFollowUp(ctx, {
      followUp,
      opportunity,
      source: "closer",
      actorUserId: userId,
    });
    return null;
  },
});

export const createManualReminderFollowUpPublic = mutation({
  args: {
    opportunityId: v.id("opportunities"),
    meetingId: v.optional(v.id("meetings")),
    contactMethod: v.union(v.literal("call"), v.literal("text")),
    reminderScheduledAt: v.number(),
    reminderNote: v.optional(v.string()),
    fromSuggestion: v.optional(fromSuggestionValidator),
    expectedStatus: expectedMissedStatusValidator,
  },
  handler: async (ctx, { expectedStatus, ...args }) => {
    const actor = await requireTenantUser(ctx, ["closer"]);
    const correction = await correctMissedMeetingForResult(ctx, actor, { ...args, expectedStatus });
    const result = await createCallbackTask(ctx, actor, args, WEB);
    await assertMissedResultRecorded(ctx, correction);
    return result;
  },
});

export type CallbackTaskArgs = {
  opportunityId: Id<"opportunities">;
  /** The call whose result this is; it is recorded held. */
  meetingId?: Id<"meetings">;
  contactMethod: "call" | "text";
  reminderScheduledAt: number;
  reminderNote?: string;
  fromSuggestion?: FromSuggestion;
};

/**
 * Every check `createManualReminderFollowUpPublic` makes, in its order, with
 * no write. Throws the refusal.
 */
async function checkCallbackTask(
  ctx: QueryCtx | MutationCtx,
  actor: CoreActor,
  args: CallbackTaskArgs,
) {
  assertCoreRole(actor, ["closer"]);
  const { userId, tenantId, role } = actor;

  const opportunity = await ctx.db.get("opportunities", args.opportunityId);
  if (!opportunity || opportunity.tenantId !== tenantId) {
    throw new Error("Opportunity not found");
  }
  if (opportunity.assignedCloserId !== userId) {
    throw new Error("Not your opportunity");
  }
  const meeting = args.meetingId ? await ctx.db.get("meetings", args.meetingId) : null;
  if (
    args.meetingId &&
    (!meeting ||
      meeting.tenantId !== tenantId ||
      meeting.opportunityId !== args.opportunityId)
  ) {
    throw new Error("Meeting does not belong to this opportunity");
  }
  const start = await resolveFollowUpStart(ctx, opportunity, meeting, "Cannot schedule follow-up");

  const now = Date.now();
  if (args.reminderScheduledAt <= now) {
    throw new Error("Reminder time must be in the future");
  }
  if (meeting) {
    assertCanRecordMeetingOutcome({
      meeting,
      opportunity,
      userId,
      role,
      now,
    });
  }
  return { userId, tenantId, opportunity, meeting, start, now };
}

/**
 * Whether `createCallbackTask` would set this call-back, without writing,
 * with the refusal it would throw returned as `{ ok: false, code, message }`.
 */
export async function checkCallbackTaskAllowed(
  ctx: QueryCtx | MutationCtx,
  actor: CoreActor,
  args: CallbackTaskArgs,
): Promise<
  CheckResult<{
    opportunityId: Id<"opportunities">;
    meetingId: Id<"meetings"> | null;
    leadId: Id<"leads">;
    /** Whether the deal moves to Follow-up, or stays there with a new task. */
    start: FollowUpStart;
  }>
> {
  return await toCheckResult(async () => {
    const { opportunity, meeting, start } = await checkCallbackTask(ctx, actor, args);
    return {
      opportunityId: opportunity._id,
      meetingId: meeting?._id ?? null,
      leadId: opportunity.leadId,
      start,
    };
  });
}

/**
 * Sets a call or text call-back task on the closer's deal and moves the deal
 * to Follow-up. With a meeting, the call is recorded held, as every other
 * outcome does. The core of `createManualReminderFollowUpPublic`
 * (docs/plans/closer-assistant.md §6.3). `provenance` tags the
 * `followUp.created` event for an agent.
 */
export async function createCallbackTask(
  ctx: MutationCtx,
  actor: CoreActor,
  args: CallbackTaskArgs,
  provenance: Provenance,
): Promise<{ followUpId: Id<"followUps"> }> {
  const { userId, tenantId, opportunity, meeting, start, now } =
    await checkCallbackTask(ctx, actor, args);

  const suggestion = args.fromSuggestion && meeting
    ? await resolveSuggestionRef(ctx, {
        tenantId,
        meetingId: meeting._id,
        ref: args.fromSuggestion,
      }).catch(() => null)
    : null;

  const followUpId = await ctx.db.insert("followUps", {
    tenantId,
    opportunityId: args.opportunityId,
    leadId: opportunity.leadId,
    closerId: userId,
    type: "manual_reminder",
    contactMethod: args.contactMethod,
    reminderScheduledAt: args.reminderScheduledAt,
    reminderNote: args.reminderNote,
    reason: "closer_initiated",
    status: "pending",
    ...(meeting ? { sourceMeetingId: meeting._id } : {}),
    createdAt: now,
    createdByUserId: userId,
    createdSource: "closer",
  });

  await emitDomainEvent(ctx, {
    tenantId,
    entityType: "followUp",
    entityId: followUpId,
    eventType: "followUp.created",
    source: "closer",
    actorUserId: userId,
    toStatus: "pending",
    metadata: {
      type: "manual_reminder",
      opportunityId: args.opportunityId,
      ...provenanceMetadata(provenance),
    },
    occurredAt: now,
  });

  await landFollowUp(ctx, args.opportunityId, start, {
    source: "closer",
    actorUserId: userId,
    occurredAt: now,
  });
  if (meeting) {
    await completeMeetingForOutcome(ctx, {
      meetingId: meeting._id,
      opportunityId: opportunity._id,
      toMeetingStatus: "held",
      recordedAt: now,
    });
    if (suggestion) {
      await markSuggestionUsed(ctx, {
        state: suggestion,
        userId,
        changedFields: args.fromSuggestion?.changedFields,
      }).catch(() => undefined);
    }
    // A recorded result plus a matched recording starts Jev's check (§6.9).
    await queueSecondOpinion(ctx, { meetingId: meeting._id, trigger: "result_recorded" });
  }

  return { followUpId };
}

export const markReminderComplete = mutation({
  args: {
    followUpId: v.id("followUps"),
    completionNote: v.optional(v.string()),
  },
  handler: async (ctx, { followUpId, completionNote }) => {
    const { userId, tenantId } = await requireTenantUser(ctx, ["closer"]);

    const followUp = await ctx.db.get("followUps", followUpId);
    if (!followUp) {
      throw new Error("Follow-up not found");
    }
    if (followUp.tenantId !== tenantId) {
      throw new Error("Access denied");
    }
    if (followUp.closerId !== userId) {
      throw new Error("Not your follow-up");
    }
    if (followUp.type !== "manual_reminder") {
      throw new Error("Not a manual reminder");
    }
    if (followUp.status !== "pending") {
      throw new Error("Follow-up is not pending");
    }

    const now = Date.now();
    await ctx.db.patch("followUps", followUpId, {
      status: "completed",
      completedAt: now,
      ...(completionNote ? { completionNote } : {}),
    });
    await emitDomainEvent(ctx, {
      tenantId,
      entityType: "followUp",
      entityId: followUpId,
      eventType: "followUp.completed",
      source: "closer",
      actorUserId: userId,
      fromStatus: followUp.status,
      toStatus: "completed",
      occurredAt: now,
    });
  },
});
