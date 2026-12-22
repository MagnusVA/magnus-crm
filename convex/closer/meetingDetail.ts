import { prospectHistory } from "../calvana/objects";
import { calvanaReassignment } from "../calvana/transferCredit";
import { meetingDetailValidator } from "./meetingDetailValidator";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { mutation, query, type QueryCtx } from "../_generated/server";
import { patchMeetingLifecycle } from "../lib/meetingLifecycle";
import { requireActiveProgram } from "../lib/paymentHelpers";
import {
  buildDealAttributionDetail,
  resolveBookingDmAttribution,
} from "../lib/attribution/detailPayload";
import {
  type MemberAvatarIdentity,
  userMemberIdentity,
} from "../lib/memberIdentity";
import {
  resolveLegacyCompatibleAttributedCloserId,
  resolveLegacyCompatibleRecordedByUserId,
} from "../lib/paymentTypes";
import { requireTenantUser, type TenantUserResult } from "../requireTenantUser";
import { canReturnToOpenDeal } from "../lib/bookingSlots";
import { loadActiveFollowUpSummary } from "../lib/activeFollowUp";
import { loadPendingRescheduleLink } from "../opportunities/dealState";
import { dealLabelOf, meetingDealLabelOf } from "../opportunities/stageLabels";
import {
  assertCanRecordMeetingOutcome,
  isMeetingOutcomeEligible,
  isMissedMeetingWithConfirmedRecording,
  ownsMeeting,
  type MissedMeetingStatus,
} from "../lib/outcomeEligibility";
import { missedResultRefusal } from "../lib/missedMeetingResult";

type MeetingHistoryEntry = Doc<"meetings"> &
  ReturnType<typeof meetingDealLabelOf> & {
    isCurrentMeeting: boolean;
  };

type EnrichedPayment = Omit<
  Doc<"paymentRecords">,
  "amount" | "attributedCloserId"
> & {
  amount: number;
  proofFileUrl: string | null;
  proofFileContentType: string | null;
  proofFileSize: number | null;
  attributedCloserId: Id<"users"> | null;
  attributedCloserName: string | null;
  attributedCloser: MemberAvatarIdentity | null;
  recordedByName: string | null;
  recordedBy: MemberAvatarIdentity | null;
};

/**
 * Get all data for the meeting detail page.
 *
 * Returns:
 * - meeting: The meeting record
 * - opportunity: The parent opportunity
 * - lead: The lead with full profile
 * - meetingHistory: All meetings for this lead across all opportunities
 * - paymentLinks: From the event type config (if configured)
 * - payments: Payment records for this opportunity
 * - attributionTeam / dmCloser / dmCloserIdentity: from the booking rows
 * - dealAttribution: every attribution row on the deal, and its touches
 *
 * Authorization:
 * - Closers can only view meetings for their assigned opportunities
 * - Admins (tenant_master, tenant_admin) can view any meeting in the tenant
 */
export const getMeetingDetail = query({
  args: { meetingId: v.id("meetings") },
  returns: meetingDetailValidator,
  handler: async (ctx, { meetingId }) => {
    const { userId, tenantId, role } = await requireTenantUser(ctx, [
      "closer",
      "tenant_master",
      "tenant_admin",
    ]);

    return await buildMeetingDetail(ctx, { userId, tenantId, role }, meetingId);
  },
});

// A Direct call has no booked program. Capture what was discussed only on
// this slot. Payment and acquisition each keep their own program history.
export const assignCallProgram = mutation({
  args: { meetingId: v.id("meetings"), programId: v.id("tenantPrograms") },
  returns: v.null(),
  handler: async (ctx, { meetingId, programId }) => {
    const { userId, tenantId, role } = await requireTenantUser(ctx, [
      "closer", "tenant_master", "tenant_admin",
    ]);
    const meeting = await ctx.db.get("meetings", meetingId);
    if (!meeting || meeting.tenantId !== tenantId) throw new Error("Meeting not found");
    const opportunity = await ctx.db.get("opportunities", meeting.opportunityId);
    if (!opportunity || opportunity.tenantId !== tenantId) throw new Error("Opportunity not found");
    const now = Date.now();
    await assertCanRecordMeetingOutcome(ctx, { meeting, opportunity, userId, role, now });
    if (
      meeting.bookingProvider !== "calvana" || meeting.bookingProgramMappingStatus !== "direct" ||
      meeting.bookingProgramId || meeting.soldProgramId || !isMeetingOutcomeEligible(meeting, now)
    ) {
      throw new ConvexError("Choose a program during a Direct call.");
    }
    if (meeting.callProgram) {
      if (meeting.callProgram.id === programId) return null;
      throw new ConvexError("A program was already chosen for this call.");
    }
    const program = await requireActiveProgram(ctx, tenantId, programId);
    await patchMeetingLifecycle(ctx, meetingId, {
      callProgram: { id: program._id, name: program.name, userId, selectedAt: now },
    });
    return null;
  },
});

/**
 * Whether the outcome bar shows on a missed meeting: only a canceled or
 * no-show meeting with a confirmed recording gets an answer; every other
 * meeting gets null and behaves as it always did. The agent tools record no
 * result on a missed meeting; this only feeds the web's outcome bar.
 */
async function loadMissedResult(
  ctx: QueryCtx,
  actor: Pick<TenantUserResult, "userId" | "role">,
  detail: { meeting: Doc<"meetings">; opportunity: Doc<"opportunities"> },
): Promise<{
  status: MissedMeetingStatus;
  canRecord: boolean;
  reason?: string;
  replacementMeetingId?: Id<"meetings">;
} | null> {
  const { meeting } = detail;
  if (!(await isMissedMeetingWithConfirmedRecording(ctx, meeting))) return null;
  const status = meeting.status as MissedMeetingStatus;
  const opportunity = await ctx.db.get("opportunities", meeting.opportunityId);
  if (!opportunity) return null;
  const refusal = await missedResultRefusal(ctx, { meeting, opportunity, actor });
  return refusal
    ? {
        status,
        canRecord: false,
        reason: refusal.message,
        ...(refusal.replacementMeetingId
          ? { replacementMeetingId: refusal.replacementMeetingId }
          : {}),
      }
    : { status, canRecord: true };
}

/** Shared reader. The caller authenticates; record authorization stays here. */
export async function buildMeetingDetail(
  ctx: QueryCtx,
  { userId, tenantId, role }: Pick<TenantUserResult, "userId" | "tenantId" | "role">,
  meetingId: Id<"meetings">,
) {
    // Load the meeting
    const meeting = await ctx.db.get("meetings", meetingId);
    if (!meeting || meeting.tenantId !== tenantId) {
      throw new Error("Meeting not found");
    }

    // Load the parent opportunity
    const opportunity = await ctx.db.get("opportunities", meeting.opportunityId);
    if (!opportunity || opportunity.tenantId !== tenantId) {
      throw new Error("Opportunity not found");
    }

    // Authorization: Closers can only see their own meetings
    if (role === "closer" && !ownsMeeting(meeting, opportunity, userId)) {
      throw new Error("Not your meeting");
    }

    // Load the lead
    const lead = await ctx.db.get("leads", opportunity.leadId);
    if (!lead || lead.tenantId !== tenantId) {
      throw new Error("Lead not found");
    }

    const [
      leadOpportunities,
      eventTypeConfig,
      paymentRecordsRaw,
      assignedCloser,
      reassignment,
      reassignedFromCloser,
      potentialDuplicateLead,
      originalMeeting,
      activeFollowUp,
      dmAttribution,
      dealAttribution,
      rescheduleLink,
      meetingFormResponses,
    ] = await Promise.all([
      ctx.db
        .query("opportunities")
        .withIndex("by_tenantId_and_leadId", (q) =>
          q.eq("tenantId", tenantId).eq("leadId", opportunity.leadId),
        )
        .take(50),
      opportunity.eventTypeConfigId
        ? ctx.db.get("eventTypeConfigs", opportunity.eventTypeConfigId)
        : Promise.resolve(null),
      ctx.db
        .query("paymentRecords")
        .withIndex("by_opportunityId_and_recordedAt", (q) =>
          q.eq("opportunityId", opportunity._id),
        )
        .take(50),
      opportunity.assignedCloserId
        ? ctx.db.get("users", opportunity.assignedCloserId)
        : Promise.resolve(null),
      meeting.bookingProvider !== "calvana" && meeting.reassignedFromCloserId
        ? ctx.db
            .query("meetingReassignments")
            .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
            .order("desc")
            .first()
        : Promise.resolve(null),
      meeting.bookingProvider !== "calvana" && meeting.reassignedFromCloserId
        ? ctx.db.get("users", meeting.reassignedFromCloserId)
        : Promise.resolve(null),
      opportunity.potentialDuplicateLeadId
        ? ctx.db.get("leads", opportunity.potentialDuplicateLeadId)
        : Promise.resolve(null),
      meeting.rescheduledFromMeetingId
        ? ctx.db.get("meetings", meeting.rescheduledFromMeetingId)
        : Promise.resolve(null),
      loadActiveFollowUpSummary(ctx, opportunity._id, meetingId),
      // The meeting's own booking, or the deal's first when it was never
      // resolved (docs/plans/phase-3-attribution.md §6.5).
      resolveBookingDmAttribution(ctx, { tenantId, opportunity, meeting }),
      buildDealAttributionDetail(ctx, opportunity),
      loadPendingRescheduleLink(ctx, opportunity._id),
      ctx.db
        .query("meetingFormResponses")
        .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
        .take(100),
    ]);

    const opportunityById = new Map<Id<"opportunities">, Doc<"opportunities">>(
      leadOpportunities.map((item) => [item._id, item]),
    );
    const meetingHistoryBatches = await Promise.all(
      leadOpportunities.map((leadOpportunity) =>
        ctx.db
          .query("meetings")
          .withIndex("by_opportunityId", (q) =>
            q.eq("opportunityId", leadOpportunity._id),
          )
          .order("desc")
          .take(20),
      ),
    );
    const meetingHistory: MeetingHistoryEntry[] = meetingHistoryBatches
      .flat()
      .flatMap((historicalMeeting) => {
        // Every meeting read here is on one of the person's deals above.
        const historicalDeal = opportunityById.get(historicalMeeting.opportunityId);
        if (role === "closer" && historicalMeeting.bookingProvider === "calvana" &&
            (!historicalDeal || !ownsMeeting(historicalMeeting,historicalDeal,userId))) return [];
        return historicalDeal
          ? [
              {
                ...historicalMeeting,
                // Only the active detail can open the provider contact.
                calvanaProspectId: undefined,
                calvanaSubmissionId: undefined,
                ...meetingDealLabelOf(historicalDeal),
                isCurrentMeeting: historicalMeeting._id === meetingId,
              },
            ]
          : [];
      })
      .sort((a, b) => b.scheduledAt - a.scheduledAt);

    const calvana = meeting.bookingProvider === "calvana";
    const restricted = calvana && (await prospectHistory(
      ctx, tenantId, meeting.calvanaProspectId, meeting.calvanaBookingId, meeting.calvanaSubmissionId,
    )).restricted;
    const eventTypeName = calvana ? null : eventTypeConfig?.displayName ?? null;
    const paymentLinks = calvana ? null : eventTypeConfig?.paymentLinks ?? null;

    const paymentUserIds = [
      ...new Set(
        paymentRecordsRaw.flatMap((payment) =>
          [
            resolveLegacyCompatibleAttributedCloserId(payment),
            resolveLegacyCompatibleRecordedByUserId(payment),
          ].filter((userId): userId is Id<"users"> => userId !== undefined),
        ),
      ),
    ];
    const paymentUsers = await Promise.all(
      paymentUserIds.map(async (paymentUserId) => [
        paymentUserId,
        await ctx.db.get("users", paymentUserId),
      ] as const),
    );
    const paymentUserNameById = new Map<Id<"users">, string | null>(
      paymentUsers.map(([paymentUserId, paymentUser]) => [
        paymentUserId,
        paymentUser && "tenantId" in paymentUser && paymentUser.tenantId === tenantId
          ? ("fullName" in paymentUser && paymentUser.fullName
              ? paymentUser.fullName
              : "email" in paymentUser
                ? paymentUser.email
                : null)
          : null,
      ]),
    );
    const paymentUserIdentityById = new Map<
      Id<"users">,
      MemberAvatarIdentity | null
    >(
      await Promise.all(
        paymentUsers.map(async ([paymentUserId, paymentUser]) => [
          paymentUserId,
          paymentUser &&
          "tenantId" in paymentUser &&
          paymentUser.tenantId === tenantId
            ? await userMemberIdentity(ctx, paymentUser)
            : null,
        ] as const),
      ),
    );

    const payments: EnrichedPayment[] = await Promise.all(
      paymentRecordsRaw
        .filter((payment) => payment.tenantId === tenantId)
        .map(async (payment) => {
          let proofFileUrl: string | null = null;
          let proofFileContentType: string | null = null;
          let proofFileSize: number | null = null;
          const attributedCloserId =
            resolveLegacyCompatibleAttributedCloserId(payment) ?? null;
          const recordedByUserId = resolveLegacyCompatibleRecordedByUserId(
            payment,
          );

          if (payment.proofFileId) {
            const [url, fileMeta] = await Promise.all([
              ctx.storage.getUrl(payment.proofFileId),
              ctx.db.system.get("_storage", payment.proofFileId),
            ]);
            proofFileUrl = url;
            if (fileMeta) {
              proofFileContentType = fileMeta.contentType ?? null;
              proofFileSize = fileMeta.size ?? null;
            }
          }

          return {
            ...payment,
            amount: payment.amountMinor / 100,
            proofFileUrl,
            proofFileContentType,
            proofFileSize,
            attributedCloserId,
            attributedCloserName:
              attributedCloserId !== null
                ? (paymentUserNameById.get(attributedCloserId) ?? null)
                : null,
            attributedCloser:
              attributedCloserId !== null
                ? (paymentUserIdentityById.get(attributedCloserId) ?? null)
                : null,
            recordedByName: recordedByUserId
              ? (paymentUserNameById.get(recordedByUserId) ?? null)
              : null,
            recordedBy: recordedByUserId
              ? (paymentUserIdentityById.get(recordedByUserId) ?? null)
              : null,
          };
        }),
    );
    payments.sort((a, b) => b.recordedAt - a.recordedAt);

    const assignedCloserSummary =
      assignedCloser && assignedCloser.tenantId === tenantId
        ? assignedCloser.fullName
          ? { fullName: assignedCloser.fullName, email: assignedCloser.email }
          : { email: assignedCloser.email }
        : null;
    const assignedCloserIdentity =
      assignedCloser && assignedCloser.tenantId === tenantId
        ? await userMemberIdentity(ctx, assignedCloser)
        : null;

    // === Feature H: Load reassignment metadata ===
    let reassignmentInfo: {
      reassignedFromCloserName: string;
      reassignedAt: number;
      reason: string;
    } | null = null;

    if (calvana) {
      reassignmentInfo = await calvanaReassignment(ctx, meeting);
    } else if (meeting.reassignedFromCloserId) {
      reassignmentInfo = {
        reassignedFromCloserName:
          reassignedFromCloser?.fullName ??
          reassignedFromCloser?.email ??
          "Unknown",
        reassignedAt: reassignment?.reassignedAt ?? meeting._creationTime,
        reason: reassignment?.reason ?? "Reassigned",
      };
    }
    // === End Feature H ===

    // === Feature E: Load potential duplicate lead info ===
    let potentialDuplicate: {
      _id: typeof opportunity.leadId;
      fullName?: string;
      email?: string;
    } | null = null;

    if (potentialDuplicateLead && potentialDuplicateLead.tenantId === tenantId) {
        potentialDuplicate = {
          _id: potentialDuplicateLead._id,
          fullName: potentialDuplicateLead.fullName,
          email: potentialDuplicateLead.email,
        };
    }
    // === End Feature E ===

    // === Feature B: Resolve reschedule chain ===
    let rescheduledFromMeeting: {
      _id: typeof meeting._id;
      scheduledAt: number;
      status: Doc<"meetings">["status"];
      durationMinutes: number;
    } | null = null;

    if (originalMeeting && originalMeeting.tenantId === tenantId) {
        rescheduledFromMeeting = {
          _id: originalMeeting._id,
          scheduledAt: originalMeeting.scheduledAt,
          status: originalMeeting.status,
          durationMinutes: originalMeeting.durationMinutes,
        };
    }
    // === End Feature B ===

    return {
      meeting: restricted ? { ...meeting, calvanaProspectId: undefined, calvanaSubmissionId: undefined } : meeting,
      // The header badge reads the stage and outcome, and the page's controls
      // read them with the pending reschedule link, which with a Follow-up
      // deal is today's `reschedule_link_sent` (docs/plans/phase-5-deal-status.md
      // §6.1, §6.4; lib/deal-controls.ts).
      opportunity: {
        ...opportunity,
        ...dealLabelOf(opportunity),
        rescheduleLinkPending: rescheduleLink.count > 0,
      },
      lead,
      bookingAnswers: restricted ? [] : meetingFormResponses
        .filter((response) => response.tenantId === tenantId)
        .sort((a, b) =>
          a.capturedAt - b.capturedAt || a.fieldKey.localeCompare(b.fieldKey),
        )
        .map(({ fieldKey, questionLabelSnapshot, answerText, capturedAt }) => ({
          fieldKey,
          question: questionLabelSnapshot,
          answer: answerText,
          capturedAt,
        })),
      assignedCloser: assignedCloserSummary,
      meetingHistory,
      eventTypeName,
      paymentLinks,
      payments,
      reassignmentInfo,
      potentialDuplicate,
      rescheduledFromMeeting,
      assignedCloserIdentity,
      attributionTeam: dmAttribution.team,
      dmCloser: dmAttribution.dmCloser,
      dmCloserIdentity: dmAttribution.dmCloserIdentity,
      dealAttribution,
      activeFollowUp,
      canReturnToOpenDeal: await canReturnToOpenDeal(ctx,opportunity,meeting),
      missedResult: await loadMissedResult(ctx, { userId, role }, { meeting, opportunity }),
    };
}
