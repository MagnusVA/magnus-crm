import { allocateProgramLinkCode, linkCodeOwners } from "./tenantPrograms/shared";
import { isLinkCode, programLinkCodes } from "./lib/closerLinks";
import { mergedLeadIds } from "./lib/mergedLeads";
import { assertMeetingProjection, assertMeetingProjectionBucket, assertMeetingProjectionSource } from "./operations/meetingProjectionChecks";
import {
  assertActivityEventCountEntries,
  backfillActivityEventCountEntries,
} from "./reporting/activityEventCounts";
import { humanSignals } from "./fathom/rules";
import { Migrations } from "@convex-dev/migrations";
import { v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { adoptRawDelivery, deliveryMetadata } from "./pipeline/receipts";
import {
  DISMISSED_REASON,
  dismissBlockedDelivery,
  isDismissible,
} from "./pipeline/dismissal";
import { requestMeetingProjection } from "./operations/meetingStats";
import {
  assertMeetingCallType,
  backfillMeetingCallType,
  reverseCallTypeChange,
} from "./reporting/callTypeBackfill";
import { components, internal } from "./_generated/api";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import {
  attributionsForDeal,
  attributionsForMeeting,
  expectedLeadGenRow,
  qualificationCreditsSetter,
  type DealAttribution,
} from "./lib/attribution/dealAttributions";
import { deriveStoredEventLinks, storedLeadIdMatches } from "./lib/domainEventLinks";
import { getPersonProgramEnrollment } from "./enrollments/read";
import { derivePersonEnrollments, paymentCounts } from "./lib/enrollments";
import { lifecycleProblems, planLeadLifecycleRederive, rederiveLeadLifecycle } from "./lib/leadLifecycle";
import { personProspects, prospectConversionProblems } from "./lib/prospectConversions";
import {
  recomputeResparkState,
  refreshResparkTeamOfProspect,
  resparkPool,
  resparkStateProblems,
  resparkTeamPool,
} from "./lib/respark/state";
import { dailyStatKey } from "./leadGen/aggregates";
import { runningBusinessDayRebuild } from "./lib/businessDayRebuildState";
import { RESPARK_GROUPS, type ResparkGroup } from "./lib/respark/validators";
import { computeLatestActivityAt } from "./lib/opportunityActivity";
import {
  ensureUserTeamMember,
  linkDmCloserTeamMember,
  linkLeadGenWorkerTeamMember,
  linkSlackUserTeamMember,
  teamMemberRoleRecords,
} from "./lib/teamMembers";
import { leadGenWeekdayForBusinessDate } from "./leadGen/schedules";
import { scheduleRowInForceOn } from "./workSchedules/datedRows";
import {
  customerFieldsFromEnrollments,
  isVisibleLifecycle,
  loadPersonDeals,
  projectedLifecycle,
  rebuildLeadCustomerSearchRow,
} from "./leadCustomers/projection";
import { upsertOpportunitySearchProjection } from "./lib/opportunitySearch";
import { qualificationRowStage, rebuildQualificationRow } from "./operations/projections";
import {
  expireStaleSlackOpportunity,
  isStaleSlackBacklog,
} from "./slack/staleExpiry";
import {
  computePersonTouches,
  sameTouch,
  type TouchSnapshot,
} from "./lib/touches";
import { isAllowedStageOutcome } from "./opportunities/stages";
import {
  isMissedMeetingLoss,
  loadPendingRescheduleLink,
} from "./opportunities/dealState";
import { opportunityByStage } from "./reporting/aggregates";
import {
  isLeadGenDealAggregateEligible,
  leadGenDealsByWorker,
} from "./leadGen/leadGenDealsAggregate";
import {
  isOpenDealAgingEligible,
  isPersonLossEligible,
  openDealAging,
  personLosses,
} from "./reporting/pipelineHealthAggregates";
import {
  assertTenantOnCoverage,
  migrateTenantToCoverage,
} from "./lib/bookingSetup/coverageData";

export const migrations = new Migrations<DataModel>(components.migrations);

export const run = migrations.runner();

export const backfillOpenDealAging = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (ctx, deal) => {
    if (isOpenDealAgingEligible(deal)) {
      await openDealAging.insertIfDoesNotExist(ctx, deal);
    }
  },
});

export const backfillPersonLosses = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (ctx, deal) => {
    if (isPersonLossEligible(deal)) {
      await personLosses.insertIfDoesNotExist(ctx, deal);
    }
  },
});

/** Prove membership at the expected key for THIS deal, not another deal
 * sharing its key. The component records progress only after a batch passes. */
export const assertPipelineHealthAggregates = migrations.define({
  table: "opportunities",
  // Up to four aggregate lookups (count and sum, two aggregates) per open
  // deal, each a few index reads: 100 deals stay well under 4,096 reads.
  batchSize: 100,
  migrateOne: async (ctx, deal) => {
    if (isOpenDealAgingEligible(deal)) {
      const key: [typeof deal.stage, number] = [deal.stage, deal.nextMeetingAt ?? 0];
      const bound = { key, id: deal._id, inclusive: true };
      if (await openDealAging.count(ctx, {
        namespace: deal.tenantId,
        bounds: { lower: bound, upper: bound },
      }) !== 1) {
        throw new Error(`openDealAging mismatch: ${deal._id}`);
      }
      if (await openDealAging.sum(ctx, {
        namespace: deal.tenantId,
        bounds: { lower: bound, upper: bound },
      }) !== deal.createdAt) {
        throw new Error(`openDealAging sum mismatch: ${deal._id}`);
      }
    }
    if (isPersonLossEligible(deal)) {
      const key: [number, Id<"users"> | ""] = [deal.lostAt!, deal.lostByUserId ?? ""];
      const bound = { key, id: deal._id, inclusive: true };
      if (await personLosses.count(ctx, {
        namespace: deal.tenantId,
        bounds: { lower: bound, upper: bound },
      }) !== 1) {
        throw new Error(`personLosses mismatch: ${deal._id}`);
      }
    }
  },
});

export const backfillOpportunitySourceAndActivity = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (ctx, opportunity) => {
    const patch: {
      source?: "calendly";
      latestActivityAt?: number;
    } = {};

    if (opportunity.source === undefined) {
      patch.source = "calendly";
    }

    if (opportunity.latestActivityAt === undefined) {
      patch.latestActivityAt = computeLatestActivityAt(opportunity);
    }

    if (Object.keys(patch).length > 0) {
      await ctx.db.patch("opportunities", opportunity._id, patch);
    }
  },
});

export const assertOpportunitySourceAndActivityBackfilled = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (_ctx, opportunity) => {
    if (opportunity.source === undefined) {
      throw new Error(`Opportunity ${opportunity._id} is missing source`);
    }
    if (opportunity.latestActivityAt === undefined) {
      throw new Error(
        `Opportunity ${opportunity._id} is missing latestActivityAt`,
      );
    }
  },
});

export const backfillOpportunitySearchProjection = migrations.define({
  table: "opportunities",
  batchSize: 100,
  migrateOne: async (ctx, opportunity) => {
    await upsertOpportunitySearchProjection(ctx, opportunity._id);
  },
});

export const assertOpportunitySearchProjectionBackfilled = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (ctx, opportunity) => {
    const projection = await ctx.db
      .query("opportunitySearch")
      .withIndex("by_opportunityId", (q) =>
        q.eq("opportunityId", opportunity._id),
      )
      .unique();

    if (!projection) {
      throw new Error(
        `Opportunity ${opportunity._id} is missing an opportunitySearch projection`,
      );
    }
    // The row keeps no copy of the deal's stage (docs/plans/phase-5-deal-status.md §4.8).
    if (
      projection.tenantId !== opportunity.tenantId ||
      projection.leadId !== opportunity.leadId
    ) {
      throw new Error(
        `Opportunity ${opportunity._id} has a stale opportunitySearch projection`,
      );
    }
  },
});

export const backfillLeadCustomerSearchRows = migrations.define({
  table: "leads",
  batchSize: 100,
  migrateOne: async (ctx, lead) => {
    await rebuildLeadCustomerSearchRow(ctx, lead.tenantId, lead._id);
  },
});

export const assertLeadCustomerSearchRowsBackfilled = migrations.define({
  table: "leads",
  batchSize: 100,
  migrateOne: async (ctx, lead) => {
    const row = await ctx.db
      .query("leadCustomerSearchRows")
      .withIndex("by_tenantId_and_leadId", (q) =>
        q.eq("tenantId", lead.tenantId).eq("leadId", lead._id),
      )
      .unique();

    if (!row) {
      throw new Error(`Lead ${lead._id} is missing leadCustomerSearchRows row`);
    }
    if (row.tenantId !== lead.tenantId || row.leadId !== lead._id) {
      throw new Error(`Lead ${lead._id} has mismatched projection identity`);
    }
    if (row.leadStatus !== lead.status) {
      throw new Error(`Lead ${lead._id} has stale leadStatus projection`);
    }

    // The customer fields as the projection derives them from enrollments
    // (docs/plans/phase-4-customers.md §6.1, §8).
    const deals = await loadPersonDeals(ctx, lead.tenantId, lead._id);
    const expected = await customerFieldsFromEnrollments(ctx, lead.tenantId, lead._id, deals);
    const expectedLifecycle = projectedLifecycle(lead, expected.isCustomer);

    if (row.lifecycle !== expectedLifecycle) {
      throw new Error(`Lead ${lead._id} has stale lifecycle projection`);
    }
    if (row.isSearchVisible !== isVisibleLifecycle(expectedLifecycle)) {
      throw new Error(`Lead ${lead._id} has invalid visibility projection`);
    }
    for (const field of [
      "customerStatus",
      "totalPaidMinor",
      "paymentCurrency",
      "convertedAt",
    ] as const) {
      if (row[field] !== expected[field]) {
        throw new Error(`Lead ${lead._id} has stale ${field} projection`);
      }
    }
  },
});

export const backfillSlackQualificationEvents = migrations.define({
  table: "opportunities",
  batchSize: 100,
  migrateOne: async (ctx, opportunity) => {
    if (opportunity.source !== "slack_qualified" || !opportunity.qualifiedBy) {
      return;
    }

    const existing = await ctx.db
      .query("slackQualificationEvents")
      .withIndex("by_tenantId_and_opportunityId", (q) =>
        q
          .eq("tenantId", opportunity.tenantId)
          .eq("opportunityId", opportunity._id),
      )
      .first();
    if (existing) {
      await rebuildQualificationRow(ctx, existing._id);
      return;
    }

    const lead = await ctx.db.get("leads", opportunity.leadId);
    const installations = await ctx.db
      .query("slackInstallations")
      .withIndex("by_teamId_and_appId", (q) =>
        q.eq("teamId", opportunity.qualifiedBy!.slackTeamId),
      )
      .take(10);
    const installation = installations.find(
      (row) => row.tenantId === opportunity.tenantId && row.status === "active",
    );
    if (!installation) {
      throw new Error(
        `Missing active Slack installation for opportunity ${opportunity._id}`,
      );
    }

    const eventId = await ctx.db.insert("slackQualificationEvents", {
      tenantId: opportunity.tenantId,
      installationId: installation._id,
      leadId: opportunity.leadId,
      opportunityId: opportunity._id,
      resultKind: "created_opportunity",
      qualifiedBy: opportunity.qualifiedBy,
      slackUserId: opportunity.qualifiedBy.slackUserId,
      slackTeamId: opportunity.qualifiedBy.slackTeamId,
      fullNameSnapshot: lead?.fullName ?? lead?.email ?? "Unknown lead",
      platform: "other_social",
      handleSnapshot: "",
      submittedAt: opportunity.qualifiedBy.submittedAt,
      createdAt: opportunity.createdAt,
    });

    if (opportunity.qualifiedAt === undefined) {
      await ctx.db.patch("opportunities", opportunity._id, {
        qualifiedAt: opportunity.qualifiedBy.submittedAt,
      });
    }
    await rebuildQualificationRow(ctx, eventId);
  },
});

// Fix forward: before transitionOpportunity, closer, admin and side-deal
// outcomes never rebuilt qualification rows, so a row could keep the status
// and closer from booking time.
export const rebuildQualificationRows = migrations.define({
  table: "slackQualificationEvents",
  batchSize: 100,
  migrateOne: async (ctx, event) => {
    await rebuildQualificationRow(ctx, event._id);
  },
});

// Each row copies its deal's stage and outcome (from Phase 5 PR 3) and
// closer, or none of them with no deal. Throws naming the event.
export const assertQualificationRowsCurrent = migrations.define({
  table: "slackQualificationEvents",
  batchSize: 200,
  migrateOne: async (ctx, event) => {
    const row = await ctx.db
      .query("operationsQualificationRows")
      .withIndex("by_qualificationEventId", (q) =>
        q.eq("qualificationEventId", event._id),
      )
      .unique();
    if (!row) {
      throw new Error(`Qualification event ${event._id} has no qualification row`);
    }
    const opportunity = event.opportunityId
      ? await ctx.db.get("opportunities", event.opportunityId)
      : null;
    const dealStage = qualificationRowStage(opportunity);
    if (
      row.dealStage !== dealStage?.stage ||
      row.dealOutcome !== dealStage?.outcome ||
      row.assignedCloserId !== opportunity?.assignedCloserId
    ) {
      throw new Error(`Qualification event ${event._id} has a stale qualification row`);
    }
  },
});

// Closes the Slack opportunities that had already passed the stale expiry
// before the hourly cron's cutover (slack/staleExpiry.ts). Check the count
// with slack/staleExpiry:previewStaleSlackOpportunities first. Each closed
// opportunity is a real lost deal, with its counters and domain event.
export const expireStaleSlackBacklog = migrations.define({
  table: "opportunities",
  batchSize: 20,
  migrateOne: async (ctx, opportunity) => {
    if (isStaleSlackBacklog(opportunity)) {
      await expireStaleSlackOpportunity(ctx, opportunity._id, Date.now());
    }
  },
});

export const assertStaleSlackBacklogExpired = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (_ctx, opportunity) => {
    if (isStaleSlackBacklog(opportunity)) {
      throw new Error(`Slack opportunity ${opportunity._id} is still pending past the expiry`);
    }
  },
});

export const backfillLeadGenDailyStatScheduledHours = migrations.define({
  table: "leadGenDailyStats",
  batchSize: 100,
  migrateOne: async (ctx, stat) => {
    // The schedule in force on the stat's day (schedules are dated).
    const schedule = await scheduleRowInForceOn(
      ctx,
      stat.tenantId,
      { table: "leadGenWorkerSchedules", workerId: stat.workerId },
      leadGenWeekdayForBusinessDate(stat.dayKey),
      stat.dayKey,
    );
    const scheduledHours = schedule?.scheduledHours ?? 0;

    if (stat.scheduledHours !== scheduledHours) {
      await ctx.db.patch("leadGenDailyStats", stat._id, {
        scheduledHours,
        updatedAt: Date.now(),
      });
    }
  },
});

// Workpool rollout: widen schema, adopt receipts, rebuild from source, drain,
// assert every source and bucket, then enable readers. Never seed from old totals.
export const adoptWebhookDeliveryReceipts = migrations.define({
  table: "rawWebhookEvents", batchSize: 32,
  migrateOne: async (ctx, raw) => { await adoptRawDelivery(ctx, raw); },
});
export const assertWebhookDeliveryReceipts = migrations.define({
  table: "rawWebhookEvents", batchSize: 64,
  migrateOne: async (ctx, raw) => {
    const metadata = await deliveryMetadata(raw);
    const receipt = await ctx.db.query("webhookDeliveries").withIndex("by_tenantId_and_key", q => q.eq("tenantId", raw.tenantId).eq("key", metadata.key)).unique();
    if (!receipt) throw new Error("Webhook receipt missing");
  },
});
// Fix forward after PR #91: dismiss deliveries the old pipeline blocked. Preview
// with pipeline/dismissal:previewBlockedBacklogDismissal, undo with
// pipeline/dismissal:restoreDismissedDeliveries.
export const dismissBlockedBacklog = migrations.define({
  table: "webhookDeliveries", batchSize: 100,
  migrateOne: async (ctx, row) => { await dismissBlockedDelivery(ctx, row); },
});
export const assertBlockedBacklogDismissed = migrations.define({
  table: "webhookDeliveries", batchSize: 100,
  migrateOne: async (ctx, row) => {
    const log = await ctx.db.query("webhookDeliveryDismissals").withIndex("by_deliveryId", q => q.eq("deliveryId", row._id)).order("desc").first();
    // Deliveries restored on purpose are back in review and expected to be blocked.
    if (isDismissible(row) && log?.restoredAt === undefined) throw new Error(`Delivery ${row._id} is still blocked`);
    if (row.status !== "ignored" || row.reason !== DISMISSED_REASON) return;
    if (!log || log.restoredAt !== undefined) throw new Error(`Delivery ${row._id} has no dismissal log`);
    const raw = await ctx.db.get("rawWebhookEvents", row.rawEventId);
    if (raw && (!raw.processed || raw.processingReason !== DISMISSED_REASON)) throw new Error(`Delivery ${row._id} raw event is not resolved`);
  },
});
// The call-type backfill (convex/reporting/callTypeBackfill.ts): a meeting is
// a first call until a held call on its deal comes before it. Run the dry run
// first, then the backfill, then the assert; the reverse puts back every type
// the ledger recorded. Each change patches a meeting through the lifecycle
// helper, which also rebuilds the deal's meeting refs, so batches stay small.
export const backfillCallTypes = migrations.define({
  table: "meetings",
  batchSize: 25,
  migrateOne: backfillMeetingCallType,
});
export const assertCallTypes = migrations.define({
  table: "meetings",
  batchSize: 64,
  migrateOne: assertMeetingCallType,
});
export const reverseCallTypeBackfill = migrations.define({
  table: "callTypeBackfillChanges",
  batchSize: 25,
  migrateOne: reverseCallTypeChange,
});
export const rebuildMeetingProjections = migrations.define({
  table: "meetings", batchSize: 32,
  migrateOne: async (ctx, meeting) => { await requestMeetingProjection(ctx, meeting.tenantId, meeting._id); },
});
export const assertMeetingProjections = migrations.define({
  table: "meetings", batchSize: 64,
  migrateOne: assertMeetingProjection,
});
export const assertMeetingProjectionBuckets = migrations.define({
  table: "operationsMeetingStatsV2", batchSize: 1,
  migrateOne: assertMeetingProjectionBucket,
});
export const assertMeetingProjectionSources = migrations.define({
  table: "meetingProjections", batchSize: 64,
  migrateOne: assertMeetingProjectionSource,
});
export const activateMeetingProjections = internalMutation({
  args: { tenantId: v.id("tenants") }, returns: v.null(),
  handler: async (ctx, { tenantId }) => {
    const statuses = await migrations.getStatus(ctx, { migrations: [
      internal.migrations.rebuildMeetingProjections, internal.migrations.assertMeetingProjections,
      internal.migrations.assertMeetingProjectionBuckets, internal.migrations.assertMeetingProjectionSources,
    ] });
    if (statuses.length !== 4 || statuses.some(s => !s.isDone)) throw new Error("Complete rebuild and all three assertions before activating reports");
    for (const status of ["queued", "failed"] as const) {
      const pending = await ctx.db.query("meetingProjections").withIndex("by_tenantId_and_status_and_requestedAt", q => q.eq("tenantId", tenantId).eq("status", status)).first();
      const fanout = await ctx.db.query("opportunityProjectionJobs").withIndex("by_tenantId_and_status_and_requestedAt", q => q.eq("tenantId", tenantId).eq("status", status)).first();
      if (pending || fanout) throw new Error("Drain reporting work before activating reports");
    }
    await ctx.db.patch("tenants", tenantId, { meetingProjectionVersion: 2 });
    return null;
  },
});

// Phase 1 (docs/plans/phase-1-foundations.md §9). Team members first, since
// the event links read them:
// npx convex run migrations:run '{"fn":"migrations:backfillUserTeamMembers","next":["migrations:backfillLeadGenWorkerTeamMembers","migrations:backfillDmCloserTeamMembers","migrations:backfillSlackUserTeamMembers"]}'
// then the matching assert* chain, then backfillDomainEventLinks and
// assertDomainEventLinks. Each is idempotent; rerun an assert with "reset".
export const backfillUserTeamMembers = migrations.define({
  table: "users", batchSize: 50,
  migrateOne: async (ctx, user) => { await ensureUserTeamMember(ctx, user._id); },
});
export const backfillLeadGenWorkerTeamMembers = migrations.define({
  table: "leadGenWorkers", batchSize: 50,
  migrateOne: async (ctx, worker) => { await linkLeadGenWorkerTeamMember(ctx, worker._id); },
});
export const backfillDmCloserTeamMembers = migrations.define({
  table: "dmClosers", batchSize: 50,
  migrateOne: async (ctx, dmCloser) => {
    if (!dmCloser.teamMemberId || dmCloser.userId) await linkDmCloserTeamMember(ctx, dmCloser._id);
  },
});
export const backfillSlackUserTeamMembers = migrations.define({
  table: "slackUsers", batchSize: 50,
  migrateOne: async (ctx, slackUser) => {
    if (!slackUser.teamMemberId || slackUser.crmUserId) await linkSlackUserTeamMember(ctx, slackUser._id);
  },
});
async function assertTeamMemberOf(
  ctx: MutationCtx,
  record: { _id: string; tenantId: Id<"tenants">; teamMemberId?: Id<"teamMembers"> },
  expected?: Id<"teamMembers">,
) {
  if (!record.teamMemberId) throw new Error(`${record._id} has no team member`);
  const teamMember = await ctx.db.get("teamMembers", record.teamMemberId);
  if (teamMember?.tenantId !== record.tenantId) throw new Error(`${record._id} has a team member outside its tenant`);
  if (expected && record.teamMemberId !== expected) throw new Error(`${record._id} doesn't share its user's team member`);
}
async function linkedUserTeamMember(ctx: MutationCtx, userId: Id<"users"> | undefined) {
  return userId ? (await ctx.db.get("users", userId))?.teamMemberId : undefined;
}
export const assertUserTeamMembers = migrations.define({
  table: "users", batchSize: 100,
  migrateOne: async (ctx, user) => { await assertTeamMemberOf(ctx, user); },
});
export const assertLeadGenWorkerTeamMembers = migrations.define({
  table: "leadGenWorkers", batchSize: 100,
  migrateOne: async (ctx, worker) => {
    await assertTeamMemberOf(ctx, worker, await linkedUserTeamMember(ctx, worker.userId));
  },
});
export const assertDmCloserTeamMembers = migrations.define({
  table: "dmClosers", batchSize: 100,
  migrateOne: async (ctx, dmCloser) => {
    await assertTeamMemberOf(ctx, dmCloser, await linkedUserTeamMember(ctx, dmCloser.userId));
  },
});
export const assertSlackUserTeamMembers = migrations.define({
  table: "slackUsers", batchSize: 100,
  migrateOne: async (ctx, slackUser) => {
    await assertTeamMemberOf(ctx, slackUser, await linkedUserTeamMember(ctx, slackUser.crmUserId));
  },
});
export const assertTeamMembersHeld = migrations.define({
  table: "teamMembers", batchSize: 100,
  migrateOne: async (ctx, teamMember) => {
    const records = await teamMemberRoleRecords(ctx, teamMember.tenantId, teamMember._id);
    if (Object.values(records).every((rows) => rows.length === 0)) {
      throw new Error(`Team member ${teamMember._id} has no role record`);
    }
    if (records.users.length > 1) throw new Error(`Team member ${teamMember._id} has two logins`);
  },
});

// Small batches: deriving a lead reads its deals, meetings, payments, Slack
// events and lead gen matches. A health check: rerun it with "reset".
// It also checks each of the person's prospects' conversion entries
// (docs/plans/respark.md §10.2), which follow the stage times.
export const assertLeadLifecycle = migrations.define({
  table: "leads", batchSize: 25,
  migrateOne: async (ctx, lead) => {
    const problems = await lifecycleProblems(ctx, lead);
    if (lead.status !== "merged") {
      for (const prospect of await personProspects(ctx, lead.tenantId, lead._id)) {
        for (const problem of await prospectConversionProblems(ctx, prospect, lead)) {
          problems.push(`prospect ${prospect._id}: ${problem}`);
        }
      }
    }
    if (problems.length > 0) throw new Error(`Lead ${lead._id}: ${problems.join("; ")}`);
  },
});

// Fills only what is missing: a live event keeps the links it was written with.
export const backfillDomainEventLinks = migrations.define({
  table: "domainEvents", batchSize: 100,
  migrateOne: async (ctx, event) => {
    if (event.leadId !== undefined && event.teamMemberId !== undefined) return;
    const derived = await deriveStoredEventLinks(ctx, event);
    const patch = {
      ...(event.leadId === undefined && derived.leadId ? { leadId: derived.leadId } : {}),
      ...(event.teamMemberId === undefined && derived.teamMemberId ? { teamMemberId: derived.teamMemberId } : {}),
    };
    if (Object.keys(patch).length > 0) await ctx.db.patch("domainEvents", event._id, patch);
  },
});
export const assertDomainEventLinks = migrations.define({
  table: "domainEvents", batchSize: 100,
  migrateOne: async (ctx, event) => {
    const derived = await deriveStoredEventLinks(ctx, event);
    if (!(await storedLeadIdMatches(ctx, event.leadId, derived.leadId))) {
      throw new Error(`Event ${event._id} has lead ${event.leadId}, expected ${derived.leadId}`);
    }
    if (event.teamMemberId !== derived.teamMemberId && derived.teamMemberId !== undefined) {
      throw new Error(`Event ${event._id} has team member ${event.teamMemberId}, expected ${derived.teamMemberId}`);
    }
  },
});

// Phase 3 (docs/plans/phase-3-attribution.md §10). The backfills, the parity
// check and the copy clears ran in production and left with the narrow
// (§3.3). These three asserts stay as health checks, and none writes. Run
// one with "reset" at any time:
// npx convex run migrations:run '{"fn":"migrations:assertPersonTouches","reset":true}'
//   - assertPersonTouches: each person's first and latest touch (§4.5)
//   - assertBookingAttributions: each booking's rows, against its resolution
//   - assertDealAttributions: each deal's lead gen, setter and closer rows

const TOUCH_FIELDS = ["firstTouch", "latestTouch"] as const;
type TouchFields = Partial<Pick<Doc<"leads">, (typeof TOUCH_FIELDS)[number]>>;

/** The touch fields `stored` holds that don't name the computed events. */
function touchMismatches(stored: TouchFields, computed: TouchFields) {
  return TOUCH_FIELDS.filter((field) => !sameTouch(stored[field], computed[field]));
}

function touchEventId(touch: TouchSnapshot | undefined) {
  return touch?.eventId ?? "none";
}

export const assertPersonTouches = migrations.define({
  table: "leads", batchSize: 100,
  migrateOne: async (ctx, lead) => {
    if (lead.status === "merged") return;
    const computed = await computePersonTouches(ctx, { tenantId: lead.tenantId, leadId: lead._id });
    const [field] = touchMismatches(lead, computed);
    if (field) {
      throw new Error(`Lead ${lead._id} has ${field} ${touchEventId(lead[field])}, expected ${touchEventId(computed[field])}`);
    }
  },
});

// Respark (docs/plans/respark.md §10.1). The backfill sets each person's
// `lastTouch`, `resparkGroup` and `resparkTeamId` from their records and
// writes their `resparkPool` and `resparkTeamPool` entries; the assert checks each person against the same
// computation. Both stay as rebuild tools and health checks:
// npx convex run migrations:run '{"fn":"migrations:assertResparkState","reset":true}'
export const backfillResparkState = migrations.define({
  table: "leads", batchSize: 50,
  migrateOne: async (ctx, lead) => {
    await recomputeResparkState(ctx, lead);
  },
});
// A capture means in conversation, and DM portal notes and edits stop being
// evidence (docs/plans/respark.md §4.1, §4.2, §10.2): every person's
// lifecycle is re-derived under the new rules, with no events. Small batches,
// like assertLeadLifecycle, since deriving reads a person's deals, meetings,
// payments, Slack events and captures.
export const backfillCaptureLifecycle = migrations.define({
  table: "leads", batchSize: 25,
  migrateOne: async (ctx, lead) => {
    await rederiveLeadLifecycle(ctx, lead);
  },
});
// The capture backfill's dry run over the whole table (respark plan §10.2):
// one page of people, with what the backfill would do to each, read only.
// Page through it from a script and add up the pages.
export const previewCaptureLifecycle = internalQuery({
  args: { cursor: v.union(v.string(), v.null()), numItems: v.number() },
  handler: async (ctx, { cursor, numItems }) => {
    const page = await ctx.db.query("leads").paginate({ cursor, numItems });
    const counts: Record<string, number> = {};
    const add = (key: string) => {
      counts[key] = (counts[key] ?? 0) + 1;
    };
    const lower: string[] = [];
    for (const lead of page.page) {
      const plan = await planLeadLifecycleRederive(ctx, lead);
      if (plan.kind === "stage") add(`stage ${plan.before.stage}->${plan.after.stage}`);
      else if (plan.kind === "times") add(`times at ${plan.after.stage}`);
      else add(plan.kind);
      if (plan.kind === "lower") lower.push(`${lead._id}: ${plan.problem}`);
      if (plan.kind === "unchanged") {
        for (const prospect of await personProspects(ctx, lead.tenantId, lead._id)) {
          if ((await prospectConversionProblems(ctx, prospect, lead)).length > 0) add("conversion drift");
        }
      }
    }
    return { counts, lower, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export const assertResparkState = migrations.define({
  table: "leads", batchSize: 50,
  migrateOne: async (ctx, lead) => {
    const problems = await resparkStateProblems(ctx, lead);
    if (problems.length > 0) throw new Error(`Lead ${lead._id}: ${problems.join("; ")}`);
  },
});
// The pool aggregate's count per group, for the read-only check against a
// paged count of the stored groups (respark plan §9).
// Captures recorded with no team (2026-10-25): a capture whose specialist has
// a team now takes it, and so does that specialist's daily stat row. A
// specialist with no team keeps "none". The team-origin stats are rebuilt per
// day by leadGen/backfills:rebuildTeamOriginStatsDay. Both stay safe to rerun.
// The specialist's current team for a no-team capture or stat row, or null
// when there's nothing to move. Refuses while a business-day rebuild runs,
// since it stages these rows from the captures.
async function captureTeamToFill(
  ctx: MutationCtx,
  row: { tenantId: Id<"tenants">; workerId: Id<"leadGenWorkers">; teamId?: Id<"attributionTeams"> },
): Promise<Id<"attributionTeams"> | null> {
  if (row.teamId !== undefined) return null;
  const worker = await ctx.db.get("leadGenWorkers", row.workerId);
  if (worker?.tenantId !== row.tenantId || !worker.teamId) return null;
  if (await runningBusinessDayRebuild(ctx, row.tenantId)) {
    throw new Error("A business-day rebuild is running; wait for it to finish");
  }
  return worker.teamId;
}

export const backfillCaptureTeams = migrations.define({
  table: "leadGenSubmissions", batchSize: 200,
  migrateOne: async (ctx, submission) => {
    const teamId = await captureTeamToFill(ctx, submission);
    if (!teamId) return;
    await ctx.db.patch("leadGenSubmissions", submission._id, { teamId });
    // The capture may now decide the person's Respark team.
    await refreshResparkTeamOfProspect(ctx, submission.prospectId);
  },
});
export const assertCaptureTeams = migrations.define({
  table: "leadGenSubmissions", batchSize: 200,
  migrateOne: async (ctx, submission) => {
    if (submission.teamId !== undefined) return;
    const worker = await ctx.db.get("leadGenWorkers", submission.workerId);
    if (worker?.tenantId === submission.tenantId && worker.teamId) {
      throw new Error(`Capture ${submission._id} has no team; its specialist has ${worker.teamId}`);
    }
  },
});
export const backfillDailyStatTeams = migrations.define({
  table: "leadGenDailyStats", batchSize: 100,
  migrateOne: async (ctx, stat) => {
    const teamId = await captureTeamToFill(ctx, stat);
    if (!teamId) return;
    const statKey = dailyStatKey({ dayKey: stat.dayKey, workerId: stat.workerId, teamId, source: stat.source });
    const existing = await ctx.db
      .query("leadGenDailyStats")
      .withIndex("by_tenantId_and_statKey", (q) => q.eq("tenantId", stat.tenantId).eq("statKey", statKey))
      .unique();
    if (existing && existing._id !== stat._id) {
      // The same specialist, day and source under the team: add the counts
      // to that row and drop this one.
      await ctx.db.patch("leadGenDailyStats", existing._id, {
        submissions: existing.submissions + stat.submissions,
        uniqueProspectsSubmitted: existing.uniqueProspectsSubmitted + stat.uniqueProspectsSubmitted,
        duplicateProspectSubmissions: existing.duplicateProspectSubmissions + stat.duplicateProspectSubmissions,
        scheduledHours: Math.max(existing.scheduledHours, stat.scheduledHours),
        updatedAt: Date.now(),
      });
      await ctx.db.delete("leadGenDailyStats", stat._id);
      return;
    }
    await ctx.db.patch("leadGenDailyStats", stat._id, { teamId, statKey, updatedAt: Date.now() });
  },
});
export const assertDailyStatTeams = migrations.define({
  table: "leadGenDailyStats", batchSize: 200,
  migrateOne: async (ctx, stat) => {
    const key = dailyStatKey({ dayKey: stat.dayKey, workerId: stat.workerId, teamId: stat.teamId, source: stat.source });
    if (stat.statKey !== key) throw new Error(`Daily stat ${stat._id} has key ${stat.statKey}, expected ${key}`);
    if (stat.teamId !== undefined) return;
    const worker = await ctx.db.get("leadGenWorkers", stat.workerId);
    if (worker?.tenantId === stat.tenantId && worker.teamId) {
      throw new Error(`Daily stat ${stat._id} has no team; its specialist has ${worker.teamId}`);
    }
  },
});

export const resparkPoolTotals = internalQuery({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }) => {
    const counts = await resparkPool.countBatch(
      ctx,
      RESPARK_GROUPS.map((group) => ({ namespace: tenantId, bounds: { prefix: [group] as [ResparkGroup] } })),
    );
    return Object.fromEntries(RESPARK_GROUPS.map((group, index) => [group, counts[index]]));
  },
});

// The team pool aggregate's count per team and group, and in all
// (2026-10-25), for the read-only check against a paged count of the stored
// `resparkTeamId` and `resparkGroup`: an extra or stale entry shows as a
// difference, which the per-person assert can't see.
export const resparkTeamPoolTotals = internalQuery({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }) => {
    const teams = await ctx.db.query("attributionTeams")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId)).take(101);
    if (teams.length > 100) throw new Error("resparkTeamPoolTotals counts at most 100 teams");
    const pairs = teams.flatMap((team) => RESPARK_GROUPS.map((group) => [team._id, group] as const));
    const counts = await resparkTeamPool.countBatch(
      ctx,
      pairs.map(([teamId, group]) => ({
        namespace: tenantId,
        bounds: { prefix: [teamId, group] as [Id<"attributionTeams">, ResparkGroup] },
      })),
    );
    const byTeam: Record<string, Record<string, number>> = {};
    pairs.forEach(([teamId, group], index) => {
      byTeam[teamId] = { ...byTeam[teamId], [group]: counts[index] };
    });
    return { byTeam, total: await resparkTeamPool.count(ctx, { namespace: tenantId }) };
  },
});

/**
 * A closer row names its user's team member, except when that user was
 * deleted: the row keeps the user ID, and there is no team member to name
 * (12 meetings in production, booked in 2026-06 with a closer since removed).
 */
async function teamMemberMissing(ctx: MutationCtx, row: DealAttribution) {
  if (row.teamMemberId) return false;
  if (row.role === "closer" && "userId" in row.source) {
    return (await ctx.db.get("users", row.source.userId)) !== null;
  }
  return true;
}

/**
 * Whether the pipeline moved this meeting to a later booking's host
 * (`syncOpportunityMeetingsAssignedCloser`): a booking on the same deal made
 * after it went to the meeting's current closer.
 */
async function movedToLaterHost(ctx: MutationCtx, meeting: Doc<"meetings">) {
  const closerRows = await attributionsForDeal(ctx, meeting.tenantId, meeting.opportunityId, "closer");
  return closerRows.some(
    (row) =>
      row.source.kind === "booking_closer" &&
      row.source.userId === meeting.assignedCloserId &&
      row.meetingId !== meeting._id &&
      row.attributedAt > meeting.createdAt,
  );
}

// One set of rows per booking (§4.9), on the booking's deal and with its
// times, checked against the booking's own resolution: a `mapped` booking
// has its dm_team row and any other has none.
export const assertBookingAttributions = migrations.define({
  table: "meetings", batchSize: 100,
  migrateOne: async (ctx, meeting) => {
    const fail = (problem: string) => new Error(`Meeting ${meeting._id}: ${problem}`);
    const rows = await attributionsForMeeting(ctx, meeting.tenantId, meeting._id);
    for (const row of rows) {
      if (row.opportunityId !== meeting.opportunityId) {
        throw fail(`row ${row._id} is on opportunity ${row.opportunityId}, expected ${meeting.opportunityId}`);
      }
    }
    const teamRows = rows.filter((row) => row.role === "dm_team");
    const dmRows = rows.filter((row) => row.role === "dm_closer");
    const closerRows = rows.filter((row) => row.source.kind === "booking_closer");
    // One set per booking (§4.9); reassignment rows are their own facts.
    if (teamRows.length > 1) throw fail(`${teamRows.length} dm_team rows`);
    if (dmRows.length > 1) throw fail(`${dmRows.length} dm_closer rows`);
    if (closerRows.length !== 1) throw fail(`${closerRows.length} booking_closer rows, expected 1`);
    for (const row of [...teamRows, ...dmRows, ...closerRows]) {
      if (row.meetingScheduledAt !== meeting.scheduledAt || row.attributedAt !== meeting.createdAt) {
        throw fail(`${row.role} row ${row._id} doesn't carry the booking's times`);
      }
    }
    const [team] = teamRows;
    const [dm] = dmRows;
    const [closer] = closerRows;
    if (await teamMemberMissing(ctx, closer)) throw fail(`booking_closer row ${closer._id} has no team member`);
    if (closer.source.kind === "booking_closer") {
      const bookedWith = meeting.reassignedFromCloserId ?? meeting.assignedCloserId;
      if (closer.source.userId !== bookedWith && !(await movedToLaterHost(ctx, meeting))) {
        throw fail(`booking_closer row ${closer._id} names ${closer.source.userId}, expected ${bookedWith}`);
      }
    }
    if (team && (team.source.kind !== "booking_utm" || !team.teamId || team.teamMemberId)) {
      throw fail(`dm_team row ${team._id} isn't a team's booking credit`);
    }
    if (dm) {
      if (dm.source.kind !== "booking_utm" || !dm.source.dmCloserId) throw fail(`dm_closer row ${dm._id} names no DM closer`);
      const dmCloser = await ctx.db.get("dmClosers", dm.source.dmCloserId);
      if (!dm.teamMemberId || dm.teamMemberId !== dmCloser?.teamMemberId) {
        throw fail(`dm_closer row ${dm._id} has team member ${dm.teamMemberId ?? "none"}, expected ${dmCloser?.teamMemberId ?? "none"}`);
      }
      // A DM closer always brings its team.
      if (!team) throw fail(`dm_closer row ${dm._id} has no dm_team row beside it`);
    }
    if ((meeting.attributionResolution === "mapped") !== (team !== undefined)) {
      throw fail(`resolution ${meeting.attributionResolution ?? "unset"} with ${team ? "a" : "no"} dm_team row`);
    }
  },
});

// Far above the qualifications one deal gets; past it the assert stops.
const QUALIFICATIONS_PER_DEAL_LIMIT = 100;

/** The Slack qualifications that credit a deal's setters, oldest first (§4.4). */
async function creditingQualifications(ctx: MutationCtx, opportunity: Doc<"opportunities">) {
  const events = await ctx.db
    .query("slackQualificationEvents")
    .withIndex("by_tenantId_and_opportunityId_and_submittedAt", (q) =>
      q.eq("tenantId", opportunity.tenantId).eq("opportunityId", opportunity._id),
    )
    .take(QUALIFICATIONS_PER_DEAL_LIMIT + 1);
  if (events.length > QUALIFICATIONS_PER_DEAL_LIMIT) {
    throw new Error(`Opportunity ${opportunity._id} has more than ${QUALIFICATIONS_PER_DEAL_LIMIT} qualifications`);
  }
  return events.filter((event) => qualificationCreditsSetter(event.resultKind));
}

/**
 * The setters a deal credits: each crediting qualification's, or, on the
 * Slack deals older than the qualification events, `qualifiedBy`'s.
 */
async function dealSetters(ctx: MutationCtx, opportunity: Doc<"opportunities">) {
  const events = await creditingQualifications(ctx, opportunity);
  if (events.length > 0) {
    return events.map((event) => ({
      slackUserId: event.slackUserId,
      submittedAt: event.submittedAt,
      qualificationEventId: event._id,
    }));
  }
  return opportunity.qualifiedBy
    ? [{ slackUserId: opportunity.qualifiedBy.slackUserId, submittedAt: opportunity.qualifiedBy.submittedAt }]
    : [];
}

const SOURCE_KINDS_BY_ROLE: Record<DealAttribution["role"], readonly DealAttribution["source"]["kind"][]> = {
  lead_gen: ["capture", "respark"],
  setter: ["slack_qualification"],
  dm_team: ["booking_utm"],
  dm_closer: ["booking_utm"],
  closer: ["booking_closer", "reassignment", "side_deal"],
};

/** A setter's identity on a deal: its team member, else its Slack user. */

async function slackUserTeamMemberId(ctx: MutationCtx, tenantId: Id<"tenants">, slackUserId: string) {
  const slackUser = await ctx.db
    .query("slackUsers")
    .withIndex("by_tenantId_and_slackUserId", (q) => q.eq("tenantId", tenantId).eq("slackUserId", slackUserId))
    .first();
  return slackUser?.teamMemberId;
}

function captureCredit(row: Pick<DealAttribution, "source" | "teamMemberId">) {
  return JSON.stringify(
    row.source.kind === "capture"
      ? [row.source.prospectId, row.source.workerId, row.source.eventId, row.teamMemberId ?? null]
      : [row.source.kind, row.teamMemberId ?? null],
  );
}

/**
 * Whether the deal belonged to someone merged into its person after `at`: its
 * creation event names its first person, and the merge history says when that
 * person was merged. Such a deal wasn't the person's when the credit was
 * written, so it can't have ended that attempt.
 */
async function mergedInAfter(ctx: MutationCtx, deal: Doc<"opportunities">, at: number): Promise<boolean> {
  const created = await ctx.db
    .query("domainEvents")
    .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
      q.eq("tenantId", deal.tenantId).eq("entityType", "opportunity").eq("entityId", deal._id),
    )
    .take(50);
  const firstPerson = created.find((event) => event.eventType === "opportunity.created")?.leadId;
  if (!firstPerson || firstPerson === deal.leadId) return false;
  const merge = await ctx.db
    .query("leadMergeHistory")
    .withIndex("by_sourceLeadId", (q) => q.eq("sourceLeadId", firstPerson))
    .first();
  // Both are insertion times, so they compare on one clock.
  return merge !== null && merge.tenantId === deal.tenantId && merge._creationTime > at;
}

// Checks every row on the deal (a team member on every person's role, and
// references inside the tenant and on this deal), then recomputes its lead
// gen, setter and side deal rows with one fact per identity (§4.9).
export const assertDealAttributions = migrations.define({
  table: "opportunities", batchSize: 100,
  migrateOne: async (ctx, opportunity) => {
    const fail = (problem: string) => new Error(`Opportunity ${opportunity._id}: ${problem}`);
    const rows = await attributionsForDeal(ctx, opportunity.tenantId, opportunity._id);

    const checked = new Set<string>();
    for (const row of rows) {
      if (!SOURCE_KINDS_BY_ROLE[row.role].includes(row.source.kind)) {
        throw fail(`${row.role} row ${row._id} has a ${row.source.kind} source`);
      }
      if (row.role === "dm_team" ? !row.teamId || row.teamMemberId : await teamMemberMissing(ctx, row)) {
        throw fail(row.role === "dm_team"
          ? `dm_team row ${row._id} must name a team and no team member`
          : `${row.role} row ${row._id} has no team member`);
      }
      const references: Array<[string, () => Promise<{ tenantId: Id<"tenants">; opportunityId?: Id<"opportunities"> } | null>]> = [];
      const { teamMemberId, teamId, meetingId, source } = row;
      if (teamMemberId) references.push([`team member ${teamMemberId}`, () => ctx.db.get("teamMembers", teamMemberId)]);
      if (teamId) references.push([`team ${teamId}`, () => ctx.db.get("attributionTeams", teamId)]);
      if (source.kind === "booking_utm" && source.dmCloserId) {
        const dmCloserId = source.dmCloserId;
        references.push([`DM closer ${dmCloserId}`, () => ctx.db.get("dmClosers", dmCloserId)]);
      }
      if (meetingId) references.push([`meeting ${meetingId}`, () => ctx.db.get("meetings", meetingId)]);
      for (const [label, load] of references) {
        if (checked.has(label)) continue;
        const doc = await load();
        if (doc?.tenantId !== opportunity.tenantId) {
          throw fail(`${row.role} row ${row._id} references ${label}, which is missing or outside the tenant`);
        }
        if (doc.opportunityId !== undefined && doc.opportunityId !== opportunity._id) {
          throw fail(`${row.role} row ${row._id} references ${label} of opportunity ${doc.opportunityId}`);
        }
        checked.add(label);
      }
    }

    const leadGenRows = rows.filter((row) => row.role === "lead_gen" && row.source.kind === "capture");
    if (leadGenRows.length > 1) throw fail(`${leadGenRows.length} lead_gen rows`);
    const [leadGen] = leadGenRows;
    const expectedLeadGen = await expectedLeadGenRow(ctx, opportunity);
    if (!leadGen !== !expectedLeadGen) {
      throw fail(`lead_gen row ${leadGen?._id ?? "missing"}, expected ${expectedLeadGen ? "one" : "none"}`);
    }
    if (leadGen && expectedLeadGen && captureCredit(leadGen) !== captureCredit(expectedLeadGen)) {
      throw fail(`lead_gen row ${leadGen._id} credits ${captureCredit(leadGen)}, expected ${captureCredit(expectedLeadGen)}`);
    }

    const resparkRows = rows.filter((row) => row.source.kind === "respark");
    if (resparkRows.length > 1) throw fail(`${resparkRows.length} respark rows`);
    // The row's own facts: an item of this person (or of someone merged into
    // them) resparked before the deal, with the event, worker and time the
    // row names. Which respark started the attempt was decided when the deal
    // was created (§4.6); a later respark or merge doesn't undo that.
    for (const row of resparkRows) {
      if (row.source.kind !== "respark") continue;
      const { source } = row;
      const item = await ctx.db.get("resparkBatchItems", source.itemId);
      const people = await mergedLeadIds(ctx, opportunity.tenantId, opportunity.leadId);
      const event = await ctx.db.get("domainEvents", source.eventId);
      const worker = await ctx.db.get("leadGenWorkers", source.workerId);
      if (!item || item.tenantId !== opportunity.tenantId || !people.includes(item.leadId) ||
        item.result !== "resparked" || item.eventId !== source.eventId ||
        item.workerId !== source.workerId || item.workedAt === undefined ||
        item.workedAt !== row.attributedAt || item.workedAt >= opportunity.createdAt ||
        worker?.tenantId !== opportunity.tenantId || worker.teamMemberId !== row.teamMemberId ||
        event?.tenantId !== opportunity.tenantId || event.eventType !== "lead.resparked" ||
        event.occurredAt !== item.workedAt ||
        row.meetingId !== undefined || row.teamId !== undefined) {
        throw fail(`invalid respark row ${row._id}`);
      }
      // And no other deal of theirs, written before the credit, began
      // between the respark and this one. A deal written later with an
      // earlier time (a late webhook) doesn't count. A merge after the credit
      // can bring one in; the message names it.
      for (const leadId of people) {
        const earlier = await ctx.db
          .query("opportunities")
          .withIndex("by_tenantId_and_leadId_and_createdAt", (q) =>
            q.eq("tenantId", opportunity.tenantId).eq("leadId", leadId)
              .gte("createdAt", item.workedAt!).lt("createdAt", opportunity.createdAt),
          )
          .take(50);
        for (const deal of earlier) {
          if (deal._id === opportunity._id || deal._creationTime >= row._creationTime) continue;
          if (await mergedInAfter(ctx, deal, row._creationTime)) continue;
          throw fail(`respark row ${row._id} predates deal ${deal._id}`);
        }
      }
    }

    const setters = rows.flatMap((row) =>
      row.role === "setter" && row.source.kind === "slack_qualification"
        ? [row.teamMemberId ?? `no team member (${row._id})`]
        : [],
    );
    const duplicate = setters.find((key, index) => setters.indexOf(key) !== index);
    if (duplicate) throw fail(`two setter rows for ${duplicate}`);
    const expectedSetters = new Set<string>();
    // A setter with no team member gets no row (recordSetterAttribution).
    for (const setter of await dealSetters(ctx, opportunity)) {
      const teamMemberId = await slackUserTeamMemberId(ctx, opportunity.tenantId, setter.slackUserId);
      if (teamMemberId) expectedSetters.add(teamMemberId);
    }
    const missing = [...expectedSetters].filter((key) => !setters.includes(key));
    const unexpected = setters.filter((key) => !expectedSetters.has(key));
    if (missing.length > 0 || unexpected.length > 0) {
      throw fail(`setters missing ${missing.join(", ") || "none"}, unexpected ${unexpected.join(", ") || "none"}`);
    }

    const sideDealRows = rows.filter((row) => row.source.kind === "side_deal").length;
    const expectedSideDealRows = opportunity.source === "side_deal" && opportunity.assignedCloserId ? 1 : 0;
    if (sideDealRows !== expectedSideDealRows) {
      throw fail(`${sideDealRows} side_deal closer rows, expected ${expectedSideDealRows}`);
    }
  },
});

// Phase 4 (docs/plans/phase-4-customers.md §10.2). The two asserts stay as
// health checks; run them with "reset" at any time. `backfillEnrollments`
// (§10.1) ran before PR 4 and is gone: from PR 4 the enrollment's status is
// no longer copied to the customer row, so a rerun would overwrite a newer
// status with the row's.

// Each enrollment against the payments it derives from and the person it
// belongs to. From PR 4 no customer row is written or kept in step, so none
// is compared.
export const assertEnrollments = migrations.define({
  table: "enrollments", batchSize: 100,
  migrateOne: async (ctx, enrollment) => {
    const { tenantId, leadId, programId } = enrollment;
    const fail = (problem: string) => new Error(`Enrollment ${enrollment._id}: ${problem}`);
    const derived = await derivePersonEnrollments(ctx, tenantId, leadId);
    const expected = derived.find((entry) => entry.programId === programId);
    if (!expected) throw fail(`no payment for person ${leadId} and program ${programId} that isn't disputed`);
    if (expected.opportunityId !== enrollment.opportunityId || expected.enrolledAt !== enrollment.enrolledAt) {
      throw fail(`on ${enrollment.opportunityId} at ${enrollment.enrolledAt}, expected ${expected.opportunityId} at ${expected.enrolledAt}`);
    }
    const sameProgram = await ctx.db
      .query("enrollments")
      .withIndex("by_tenantId_and_leadId_and_programId", (q) =>
        q.eq("tenantId", tenantId).eq("leadId", leadId).eq("programId", programId),
      )
      .take(2);
    if (sameProgram.length > 1) throw fail(`person ${leadId} has 2 enrollments for program ${programId}`);
    const lead = await ctx.db.get("leads", leadId);
    if (!lead || lead.tenantId !== tenantId) throw fail(`person ${leadId} is missing`);
    if (lead.status !== "converted") throw fail(`person ${leadId} is ${lead.status}, expected converted`);
  },
});

// The other direction: each payment that counts has its enrollment, which
// starts no later than the payment.
export const assertPaymentEnrollments = migrations.define({
  table: "paymentRecords", batchSize: 100,
  migrateOne: async (ctx, payment) => {
    if (!paymentCounts(payment) || !payment.opportunityId) return;
    const deal = await ctx.db.get("opportunities", payment.opportunityId);
    if (!deal || deal.tenantId !== payment.tenantId) {
      throw new Error(`Payment ${payment._id}: opportunity ${payment.opportunityId} is missing`);
    }
    const enrollment = await getPersonProgramEnrollment(ctx, payment.tenantId, deal.leadId, payment.programId);
    if (!enrollment) {
      throw new Error(`Payment ${payment._id}: no enrollment for person ${deal.leadId} and program ${payment.programId}`);
    }
    if (enrollment.enrolledAt > payment.recordedAt) {
      throw new Error(`Payment ${payment._id} recorded at ${payment.recordedAt}, before enrollment ${enrollment._id} at ${enrollment.enrolledAt}`);
    }
  },
});

// Phase 5, PR 2 (docs/plans/phase-5-deal-status.md §10.5). A cancel fact
// recorded before `calendlyBookingFacts.rescheduled` existed lacks Calendly's
// flag, so the late booking of a reschedule's cancel would cancel its deal.
// These read the flag from the stored cancel and find its fact under the URIs
// the processor records it with (`deliveryMetadata`'s scheduled event, the
// row's invitee). A cancel with no fact is skipped: the fact is written when
// the delivery is processed, flag included. A payload that doesn't parse has
// no event URI, so it is skipped too.

/** The fact of a stored cancel that Calendly flagged `rescheduled`. */
async function rescheduledCancelFact(ctx: MutationCtx, raw: Doc<"rawWebhookEvents">) {
  if (raw.eventType !== "invitee.canceled") return null;
  const { eventUri, payload } = await deliveryMetadata(raw);
  if (!eventUri || payload?.rescheduled !== true) return null;
  return await ctx.db
    .query("calendlyBookingFacts")
    .withIndex("by_tenantId_and_eventUri_and_inviteeUri", (q) =>
      q.eq("tenantId", raw.tenantId).eq("eventUri", eventUri).eq("inviteeUri", raw.calendlyEventUri),
    )
    .unique();
}

export const backfillCancelRescheduledFlags = migrations.define({
  table: "rawWebhookEvents",
  batchSize: 200,
  migrateOne: async (ctx, raw) => {
    const fact = await rescheduledCancelFact(ctx, raw);
    if (fact && fact.rescheduled !== true) {
      await ctx.db.patch("calendlyBookingFacts", fact._id, { rescheduled: true });
    }
  },
});

export const assertCancelRescheduledFlags = migrations.define({
  table: "rawWebhookEvents",
  batchSize: 200,
  migrateOne: async (ctx, raw) => {
    const fact = await rescheduledCancelFact(ctx, raw);
    if (fact && fact.rescheduled !== true) {
      throw new Error(`Raw event ${raw._id}: cancel fact ${fact._id} has no rescheduled flag`);
    }
  },
});

// Phase 5 (docs/plans/phase-5-deal-status.md §10). The backfill, the parity
// queries and the clears have run and are gone, and the narrow dropped the
// status and its copies. assertDealStages stays as a health check; rerun it
// with "reset" at any time. Nothing here emits an event or moves a person's
// stage.

// Each deal's stage allows its outcome (the schema requires both); a deal a
// missed meeting closed (the system's loss, with no person:
// isMissedMeetingLoss) has its loss time; a Follow-up deal has at most one
// pending reschedule link, and a deal at any other stage has none, since a
// booking through a link expires the rest (pipeline/inviteeCreated.ts) and
// only Follow-up waits on one (§10.2). Throws on the first problem, with IDs
// and codes only.
export const assertDealStages = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (ctx, deal) => {
    const fail = (problem: string) => new Error(`Opportunity ${deal._id} ${problem}`);
    const { stage, outcome } = deal;
    if (!isAllowedStageOutcome(stage, outcome)) {
      throw fail(`has stage "${stage}", which doesn't allow outcome "${outcome}"`);
    }
    const missed = isMissedMeetingLoss(deal);
    if (missed && deal.lostAt === undefined) {
      throw fail(`is closed by a missed meeting (${missed}) and has no lostAt`);
    }
    const { count } = await loadPendingRescheduleLink(ctx, deal._id);
    if (stage === "follow_up" ? count > 1 : count > 0) {
      throw fail(`is at ${stage} and has ${count} pending reschedule links`);
    }
  },
});

// Enters every deal in opportunityByStage. Idempotent; the write hooks keep
// it from there, on the strict methods.
export const backfillOpportunityByStage = migrations.define({
  table: "opportunities",
  batchSize: 200,
  migrateOne: async (ctx, deal) => {
    await opportunityByStage.insertIfDoesNotExist(ctx, deal);
  },
});

export const backfillActivityEventCounts = migrations.define({
  table: "domainEvents",
  // 40 × 6 = 240 aggregate inserts, leaving headroom for tree reads below 4,096.
  batchSize: 40,
  migrateOne: async (ctx, event) => {
    await backfillActivityEventCountEntries(ctx, event);
  },
});

export const assertActivityEventCounts = migrations.define({
  table: "domainEvents",
  // 40 × 6 = 240 exact-entry counts, leaving headroom for tree reads below 4,096.
  batchSize: 40,
  migrateOne: async (ctx, event) => {
    await assertActivityEventCountEntries(ctx, event);
  },
});

// Dual writes are live before this runs. Repeating the migration leaves the
// row identities unchanged, including rows inserted during the backfill.
export const backfillLeadGenDealsByWorker = migrations.define({
  table: "dealAttributions",
  batchSize: 200,
  migrateOne: async (ctx, row) => {
    if (isLeadGenDealAggregateEligible(row)) {
      await leadGenDealsByWorker.insertIfDoesNotExist(ctx, row);
    }
  },
});

export const assertLeadGenDealsByWorker = migrations.define({
  table: "dealAttributions",
  batchSize: 200,
  migrateOne: async (ctx, row) => {
    if (!isLeadGenDealAggregateEligible(row)) return;
    // Equal inclusive bounds on both key and id prove this row's identity,
    // even when other attribution rows share the same worker and time.
    const entry = {
      key: [row.source.workerId, row.attributedAt] as [Id<"leadGenWorkers">, number],
      id: row._id,
      inclusive: true,
    };
    if (await leadGenDealsByWorker.count(ctx, {
      namespace: row.tenantId,
      bounds: { lower: entry, upper: entry },
    }) !== 1) {
      throw new Error(`Attribution aggregate mismatch ${row._id}`);
    }
  },
});

export const assertMeetingAttendance = migrations.define({
  table: "meetings",
  batchSize: 200,
  migrateOne: async (_ctx, meeting) => {
    if (
      (meeting.status === "held" && meeting.heldMarkedAt === undefined) ||
      (meeting.status !== "held" && meeting.heldMarkedAt !== undefined)
    ) throw new Error(meeting._id);
  },
});

// Decision 15 (docs/plans/closer-assistant.md §6.3): payments with proof
// written before the AI assistant get the file's hash from `_storage`, so the
// reuse check also catches receipts used before the deploy. A payment is
// reused when an earlier payment in its tenant holds the same hash, as a new
// payment is at write time. Hashing an older payment also flags the later
// ones that share its file, which were written before it had a hash. A
// payment whose file is gone keeps no hash. Idempotent; run it after the
// deploy, then assertPaymentProofHashes.
const PROOF_HASH_MATCHES = 20;

async function paymentsWithProofHash(
  ctx: MutationCtx,
  tenantId: Id<"tenants">,
  sha256: string,
) {
  return await ctx.db
    .query("paymentRecords")
    .withIndex("by_tenantId_and_proofSha256", (q) =>
      q.eq("tenantId", tenantId).eq("proofSha256", sha256),
    )
    .take(PROOF_HASH_MATCHES);
}

export const backfillPaymentProofHashes = migrations.define({
  table: "paymentRecords",
  batchSize: 50,
  migrateOne: async (ctx, payment) => {
    if (!payment.proofFileId || payment.proofSha256 !== undefined) return;
    const file = await ctx.db.system.get("_storage", payment.proofFileId);
    if (!file) return;
    const others = (await paymentsWithProofHash(ctx, payment.tenantId, file.sha256))
      .filter((other) => other._id !== payment._id);
    const reused = others.some((other) => other._creationTime < payment._creationTime);
    await ctx.db.patch("paymentRecords", payment._id, {
      proofSha256: file.sha256,
      ...(reused ? { proofReused: true } : {}),
    });
    for (const later of others) {
      if (later._creationTime > payment._creationTime && later.proofReused !== true) {
        await ctx.db.patch("paymentRecords", later._id, { proofReused: true });
      }
    }
  },
});

// Every payment whose proof file still exists holds that file's hash, and is
// flagged reused exactly when an earlier payment in its tenant shares it.
// Throws on the first problem, with IDs only.
export const assertPaymentProofHashes = migrations.define({
  table: "paymentRecords",
  batchSize: 50,
  migrateOne: async (ctx, payment) => {
    const fail = (problem: string) => new Error(`Payment ${payment._id} ${problem}`);
    if (!payment.proofFileId) {
      if (payment.proofSha256 !== undefined) throw fail("has a proof hash and no proof file");
      return;
    }
    const file = await ctx.db.system.get("_storage", payment.proofFileId);
    if (!file) return;
    if (payment.proofSha256 !== file.sha256) throw fail("doesn't hold its proof file's hash");
    const reused = (await paymentsWithProofHash(ctx, payment.tenantId, file.sha256)).some(
      (other) => other._id !== payment._id && other._creationTime < payment._creationTime,
    );
    if (reused !== (payment.proofReused === true)) {
      throw fail(reused ? "shares an earlier payment's proof and isn't flagged" : "is flagged reused and shares no earlier proof");
    }
  },
});

// Booking coverage (explicit Shared cells and a per-team Shared fallback).
// The booking setup page also migrates its tenant on first load. Preview one
// tenant with bookingSetup/queries:previewCoverageMigration.
export const migrateBookingCoverage = migrations.define({
  table: "tenants", batchSize: 1,
  migrateOne: async (ctx, tenant) => { await migrateTenantToCoverage(ctx, tenant._id); },
});
export const assertBookingCoverageMigrated = migrations.define({
  table: "tenants", batchSize: 1,
  migrateOne: async (ctx, tenant) => { await assertTenantOnCoverage(ctx, tenant._id); },
});

// Closer links: every program gets a link code (its `utm_content` in closer
// links), suggested from its name and unique in the tenant. Programs created
// since the deploy already have one. Idempotent; run it, then
// assertProgramLinkCodes.
export const backfillProgramLinkCodes = migrations.define({
  table: "tenantPrograms",
  batchSize: 20,
  migrateOne: async (ctx, program) => {
    if (program.linkCode !== undefined) return;
    await ctx.db.patch("tenantPrograms", program._id, {
      linkCode: await allocateProgramLinkCode(ctx, program.tenantId, program.name),
    });
  },
});

// Every program holds a well-formed link code that no other program in its
// tenant holds, current or retired. Throws on the first problem, with IDs only.
export const assertProgramLinkCodes = migrations.define({
  table: "tenantPrograms",
  batchSize: 20,
  migrateOne: async (ctx, program) => {
    const fail = (problem: string) => new Error(`Program ${program._id} ${problem}`);
    if (program.linkCode === undefined) throw fail("has no link code");
    if (!isLinkCode(program.linkCode)) throw fail("has a malformed link code");
    const owners = await linkCodeOwners(ctx, program.tenantId);
    for (const code of programLinkCodes(program)) {
      if (owners.get(code) !== program._id) throw fail("shares a link code with another program");
    }
  },
});

// Per-closer Fathom (docs/reviews/fathom-closer-oauth.html, "Two PRs"). Run
// on production (`npx convex run --prod migrations:run '{"fn":"migrations:<name>"}'`)
// in order, right after fathom/legacyShutdown:status reports done. Each step
// is paired with its assert; wait for a migration to finish
// (`npx convex run --prod --component migrations lib:getStatus`) before
// starting the next. Steps 3 and 5 refuse to run until step 2's assert
// passed after step 2's latest run; an assert started too early needs a
// rerun with "reset": true.
const recorderEmailOf = (recording: Doc<"callRecordings">) =>
  recording.recordedByEmail.trim().toLowerCase();

async function rosterNameFor(ctx: MutationCtx, recording: Doc<"callRecordings">) {
  const member = await ctx.db
    .query("fathomOrgMembers")
    .withIndex("by_tenantId_and_email", (q) =>
      q.eq("tenantId", recording.tenantId).eq("email", recorderEmailOf(recording)),
    )
    .first();
  return member?.name?.trim() || undefined;
}

async function requireRecorderNamesAsserted(ctx: MutationCtx) {
  const statuses = await migrations.getStatus(ctx, {
    migrations: ["migrations:copyFathomRecorderNames", "migrations:assertFathomRecorderNames"],
  });
  const copy = statuses.find((s) => s.name.endsWith(":copyFathomRecorderNames"));
  const check = statuses.find((s) => s.name.endsWith(":assertFathomRecorderNames"));
  const passed =
    copy?.isDone &&
    check?.isDone &&
    check.state === "success" &&
    copy.latestEnd !== undefined &&
    copy.latestEnd <= check.latestStart;
  if (!passed)
    throw new Error(
      "Run migrations:copyFathomRecorderNames, then migrations:assertFathomRecorderNames, first",
    );
}

// Step 2: call insights tells the closer's voice by Fathom's name for the
// recorder; recordings stored before that name was kept take the roster's.
export const copyFathomRecorderNames = migrations.define({
  table: "callRecordings",
  batchSize: 100,
  migrateOne: async (ctx, recording) => {
    if (recording.recorderDisplayName) return;
    const name = await rosterNameFor(ctx, recording);
    if (name) return { recorderDisplayName: name };
  },
});

export const assertFathomRecorderNames = migrations.define({
  table: "callRecordings",
  batchSize: 100,
  migrateOne: async (ctx, recording) => {
    if (!recording.recorderDisplayName && (await rosterNameFor(ctx, recording)))
      throw new Error(`Recording ${recording._id} lacks the roster's recorder name`);
  },
});

// Recordings desk rules (convex/fathom/rules.ts). Run both right after the
// deploy, in this order. No matching rule can be switched on, and the re-check
// writes nothing, until the assert has passed after the backfill's latest run.
// `fathom/rules:humanMarkPreview` reports what the backfill would mark first.
export const backfillFathomHumanDecided = migrations.define({
  table: "callRecordings",
  batchSize: 50,
  migrateOne: async (ctx, recording) => {
    if (recording.humanDecided) return;
    if ((await humanSignals(ctx, recording)).length > 0) return { humanDecided: true as const };
  },
});

export const assertFathomHumanDecided = migrations.define({
  table: "callRecordings",
  batchSize: 50,
  migrateOne: async (ctx, recording) => {
    if (recording.humanDecided) return;
    const signals = await humanSignals(ctx, recording);
    if (signals.length > 0)
      throw new Error(
        `Recording ${recording._id} was decided by a person (${signals.join(", ")}) and isn't marked`,
      );
  },
});

// Step 3: recordings stop pointing at the team-key connection.
export const unsetRecordingConnectionIds = migrations.define({
  table: "callRecordings",
  batchSize: 100,
  migrateOne: async (ctx, recording) => {
    if (recording.connectionId === undefined) return;
    await requireRecorderNamesAsserted(ctx);
    return { connectionId: undefined };
  },
});

export const assertNoRecordingConnectionIds = migrations.define({
  table: "callRecordings",
  batchSize: 200,
  migrateOne: async (_ctx, recording) => {
    if (recording.connectionId !== undefined)
      throw new Error(`Recording ${recording._id} still has a team-key connection`);
  },
});

// Step 4: team-key receipts. Dropped ones keep their 7-day trace without the
// connection; every other one goes with its payload file.
export const retireLegacyFathomReceipts = migrations.define({
  table: "fathomWebhookEvents",
  batchSize: 50,
  migrateOne: async (ctx, receipt) => {
    const legacy =
      receipt.connectionId !== undefined ||
      receipt.holdUntil !== undefined ||
      receipt.status === "held";
    if (!legacy) return;
    if (receipt.status === "dropped") return { connectionId: undefined, holdUntil: undefined };
    if (receipt.payloadStorageId && (await ctx.db.system.get("_storage", receipt.payloadStorageId)))
      await ctx.storage.delete(receipt.payloadStorageId);
    await ctx.db.delete("fathomWebhookEvents", receipt._id);
  },
});

export const assertNoLegacyReceipts = migrations.define({
  table: "fathomWebhookEvents",
  batchSize: 200,
  migrateOne: async (_ctx, receipt) => {
    if (
      receipt.connectionId !== undefined ||
      receipt.holdUntil !== undefined ||
      receipt.status === "held"
    )
      throw new Error(`Receipt ${receipt._id} is still a team-key receipt`);
  },
});

// Step 5: the roster and the team-key rows. A row whose key isn't erased yet
// is skipped; run fathom/legacyShutdown:run first. Then
// assertLegacyFathomTablesEmpty.
export const deleteFathomRoster = migrations.define({
  table: "fathomOrgMembers",
  batchSize: 50,
  migrateOne: async (ctx, member) => {
    await requireRecorderNamesAsserted(ctx);
    await ctx.db.delete("fathomOrgMembers", member._id);
  },
});

export const deleteLegacyFathomConnections = migrations.define({
  table: "tenantFathomConnections",
  batchSize: 10,
  migrateOne: async (ctx, row) => {
    if (row.apiKey !== "") return;
    await requireRecorderNamesAsserted(ctx);
    await ctx.db.delete("tenantFathomConnections", row._id);
  },
});

export const assertLegacyFathomTablesEmpty = internalQuery({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const roster = await ctx.db.query("fathomOrgMembers").take(1);
    const connections = await ctx.db.query("tenantFathomConnections").take(1);
    if (roster.length || connections.length)
      throw new Error(
        `Legacy Fathom rows remain: roster ${roster.length ? "yes" : "no"}, team-key rows ${connections.length ? "yes" : "no"}`,
      );
    return null;
  },
});
