import { deleteActivityEventCounts } from "../reporting/activityEventCounts";
import { deletePipelineHealthAggregates } from "../reporting/pipelineHealthAggregates";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "../_generated/server";

import { deleteLeadGenDealAggregate } from "../leadGen/leadGenDealsAggregate";
import {
  getTenantCalendlyConnectionState,
  updateTenantCalendlyConnection,
  webhookSetupInProgress,
} from "../lib/tenantCalendlyConnection";
import { rejectRequest } from "../lib/observability/errors";
import { resparkResultsByWorker } from "../lib/respark/items";
import { deleteResparkPoolEntry } from "../lib/respark/state";

const CLEANUP_BATCH_SIZE = 128;
// Each event deletes 5-6 aggregate entries, each requiring several index reads.
const DOMAIN_EVENT_CLEANUP_BATCH_SIZE = 40;

// Each tenant-scoped table, with an index whose first field is tenantId.
const TENANT_INDEX_BY_TABLE = {
  calvanaConnections: "by_tenantId",
  calvanaSetups: "by_tenantId",
  calvanaObjects: "by_tenantId_and_subjectId",
  calvanaReceipts: "by_tenantId_and_eventId",
  calvanaReceiptSweeps: "by_tenantId",
  calvanaRosterChanges: "by_tenantId_and_workspaceId_and_acceptedAt",
  bookingCommands: "by_tenantId_and_requestId",
  bookingSettlements: "by_tenantId_and_meetingId",
  bookingReviews: "by_tenantId_and_status_and_createdAt",
  bookingIdentityDecisions: "by_tenantId_and_email_and_leadId",
  bookingProviderChanges: "by_tenantId_and_changedAt",
  calvanaBudgets: "by_tenantId_and_name",
  calendlyOrgMembers: "by_tenantId_and_calendlyUserUri",
  billingExportEvents: "by_tenantId_and_createdAt",
  billingOpsReadinessChecks: "by_tenantId_and_checkedAt",
  closerUnavailability: "by_tenantId_and_date",
  dealAttributions: "by_tenantId_and_meetingId",
  enrollments: "by_tenantId_and_enrolledAt",
  eventTypeConfigs: "by_tenantId",
  followUps: "by_tenantId_and_closerId_and_status",
  leadIdentifiers: "by_tenantId_and_value",
  leadMergeHistory: "by_tenantId",
  leads: "by_tenantId",
  meetingReassignments: "by_tenantId_and_reassignedAt",
  meetings: "by_tenantId_and_scheduledAt",
  opportunities: "by_tenantId",
  paymentRecords: "by_tenantId_and_recordedAt",
  rawWebhookEvents: "by_tenantId_and_receivedAt",
  resparkBatchItems: "by_tenantId_and_workedAt",
  resparkBatches: "by_tenantId_and_userId_and_createdAt",
  tenantCalendlyConnections: "by_tenantId",
  teamMembers: "by_tenantId",
  users: "by_tenantId",
  // AI assistant tables (docs/plans/closer-assistant.md §8).
  callNotes: "by_tenantId_and_opportunityId_and_createdAt",
  mcpFeedback: "by_tenantId_and_createdAt",
  paymentProofUploads: "by_tenantId_and_userId_and_status",
  endOfDayReports: "by_tenantId_and_periodEnd",
  tenantFathomConnections: "by_tenantId",
  fathomOrgMembers: "by_tenantId_and_email",
  fathomWebhookEvents: "by_tenantId_and_webhookMessageId",
  fathomSplitJobs: "by_tenantId_and_createdAt",
  fathomOAuthStates: "by_tenantId",
  fathomGrants: "by_tenantId_and_provenEmail_and_state",
  fathomCloserConnections: "by_tenantId_and_userId",
  callRecordings: "by_tenantId_and_fathomRecordingId",
  secondOpinions: "by_tenantId_and_createdAt",
  callInsightRuns: "by_tenantId_and_createdAt",
  callInsightFacts: "by_tenantId_and_kind_and_scheduledAt",
  callInsightBudgets: "by_tenantId_and_monthKey",
  callInsightJobs: "by_tenantId_and_createdAt",
  callInsightJobItems: "by_tenantId_and_jobId",
  callInsightItemReviews: "by_tenantId_and_state_and_createdAt",
  resultSuggestionStates: "by_tenantId_and_kind_and_createdAt",
  callInsightEvalCases: "by_tenantId_and_campaign_and_split",
  callInsightEvalLabels: "by_tenantId_and_caseId",
  callInsightEvalReports: "by_tenantId_and_kind_and_createdAt",

} as const satisfies {
  [T in keyof DataModel]?: keyof DataModel[T]["indexes"];
};

type TenantScopedTable = keyof typeof TENANT_INDEX_BY_TABLE;

function requireCleanedFathomGrant(grant: Doc<"fathomGrants">) {
  if (grant.state !== "retired" || grant.cleanupDoneAt === undefined) {
    throw rejectRequest(
      "fathom.teardown_cleanup_pending",
      "A Fathom webhook still needs cleanup. Retry tenant teardown after cleanup finishes.",
    );
  }
}

export const suspendTenantForTeardown = internalMutation({
  args: { tenantId: v.id("tenants"), deletedWebhookUri: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { tenantId, deletedWebhookUri }) => {
    // Teardown and new subscription/refresh attempts read the same two rows.
    // Never revoke a stale grant or drop a replacement endpoint on the floor.
    const conn = await getTenantCalendlyConnectionState(ctx, tenantId);
    if (webhookSetupInProgress(conn) || (conn?.refreshLockUntil ?? 0) > Date.now() ||
        conn?.webhookUri !== deletedWebhookUri) {
      throw new Error("Calendly setup or refresh is in progress. Retry workspace removal shortly.");
    }
    if (deletedWebhookUri) {
      // A later Calvana or Fathom cleanup may need to retry after token expiry.
      await updateTenantCalendlyConnection(ctx, tenantId, { webhookUri: undefined });
    }
    await ctx.db.patch("tenants", tenantId, { status: "suspended" });
    return null;
  },
});

export const retireFathomGrantsBatch = internalMutation({
  args: { tenantId: v.id("tenants"), paginationOpts: paginationOptsValidator },
  returns: v.object({
    grantIds: v.array(v.id("fathomGrants")),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, { tenantId, paginationOpts }) => {
    const tenant = await ctx.db.get("tenants", tenantId);
    if (tenant?.status !== "suspended") {
      throw rejectRequest("fathom.teardown_not_started", "Start tenant teardown before retiring its Fathom grants.");
    }
    const { page, continueCursor, isDone } = await ctx.db
      .query("fathomGrants")
      .withIndex("by_tenantId_and_provenEmail_and_state", (q) => q.eq("tenantId", tenantId))
      .paginate(paginationOpts);
    const now = Date.now();
    const grantIds: Id<"fathomGrants">[] = [];
    for (const grant of page) {
      if (grant.state === "active") {
        await ctx.db.patch("fathomGrants", grant._id, {
          state: "retired",
          retiredAt: now,
          cleanupDueAt: now,
          live: undefined,
          history: undefined,
        });
      }
      if (grant.cleanupDoneAt === undefined) grantIds.push(grant._id);
    }
    return { grantIds, continueCursor, isDone };
  },
});

export const assertFathomGrantsCleaned = internalQuery({
  args: { grantIds: v.array(v.id("fathomGrants")) },
  returns: v.null(),
  handler: async (ctx, { grantIds }) => {
    for (const id of grantIds) {
      const grant = await ctx.db.get("fathomGrants", id);
      if (grant) requireCleanedFathomGrant(grant);
    }
    return null;
  },
});

async function deletePaymentRecordsBatch(
  ctx: MutationCtx,
  tenantId: Id<"tenants">,
) {
  const rows = await ctx.db
    .query("paymentRecords")
    .withIndex("by_tenantId_and_recordedAt", (q) => q.eq("tenantId", tenantId))
    .take(CLEANUP_BATCH_SIZE);

  for (const row of rows) {
    if (row.proofFileId) {
      await ctx.storage.delete(row.proofFileId);
    }
    await ctx.db.delete("paymentRecords", row._id);
  }

  return rows.length;
}

async function deleteByTenantIdBatch<TableName extends TenantScopedTable>(
  ctx: MutationCtx,
  tableName: TableName,
  tenantId: Id<"tenants">,
) {
  if (tableName === "fathomGrants") {
    const grants = await ctx.db
      .query("fathomGrants")
      .withIndex(TENANT_INDEX_BY_TABLE.fathomGrants, (q) => q.eq("tenantId", tenantId))
      .take(CLEANUP_BATCH_SIZE);
    for (const grant of grants) {
      requireCleanedFathomGrant(grant);
      await ctx.db.delete("fathomGrants", grant._id);
    }
    return grants.length;
  }
  if (tableName === "dealAttributions") {
    const rows = await ctx.db
      .query("dealAttributions")
      .withIndex("by_tenantId_and_meetingId", (q) => q.eq("tenantId", tenantId))
      .take(CLEANUP_BATCH_SIZE);
    for (const row of rows) {
      await deleteLeadGenDealAggregate(ctx, row);
      await ctx.db.delete("dealAttributions", row._id);
    }
    return rows.length;
  }
  const rows = await ctx.db
    .query(tableName)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .withIndex(TENANT_INDEX_BY_TABLE[tableName], (q: any) =>
      q.eq("tenantId", tenantId),
    )
    .take(CLEANUP_BATCH_SIZE);

  for (const row of rows) {
    if (tableName === "opportunities") {
      const id = ctx.db.normalizeId("opportunities", row._id);
      const deal = id && await ctx.db.get("opportunities", id);
      if (deal) await deletePipelineHealthAggregates(ctx, deal);
    }
    if (tableName === "resparkBatchItems") {
      const id = ctx.db.normalizeId("resparkBatchItems", row._id);
      const item = id && await ctx.db.get("resparkBatchItems", id);
      if (item) await resparkResultsByWorker.delete(ctx, item);
    }
    if (tableName === "leads") {
      const id = ctx.db.normalizeId("leads", row._id);
      const lead = id && await ctx.db.get("leads", id);
      if (lead) await deleteResparkPoolEntry(ctx, lead);
    }
    if (tableName === "fathomWebhookEvents") {
      const id = ctx.db.normalizeId("fathomWebhookEvents", row._id);
      const event = id && await ctx.db.get("fathomWebhookEvents", id);
      if (event?.payloadStorageId) await ctx.storage.delete(event.payloadStorageId);
    }
    if (tableName === "callRecordings") {
      const id = ctx.db.normalizeId("callRecordings", row._id);
      const recording = id && await ctx.db.get("callRecordings", id);
      if (recording?.transcriptStorageId) {
        await ctx.storage.delete(recording.transcriptStorageId);
      }
    }
    if (tableName === "paymentProofUploads") {
      const id = ctx.db.normalizeId("paymentProofUploads", row._id);
      const upload = id && await ctx.db.get("paymentProofUploads", id);
      // An attached file backs a payment, whose own cleanup deletes it.
      if (upload?.storageId && upload.status !== "attached") {
        await ctx.storage.delete(upload.storageId);
      }
    }
    await ctx.db.delete(tableName, row._id);
  }

  return rows.length;
}

export const insertTenant = internalMutation({
  args: {
    companyName: v.string(),
    contactEmail: v.string(),
    workosOrgId: v.string(),
    notes: v.optional(v.string()),
    createdBy: v.string(),
    inviteTokenHash: v.string(),
    inviteExpiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    return await ctx.db.insert("tenants", {
      ...args,
      status: "pending_signup",
      businessDayAppliedVersion: 0,
    });
  },
});

export const patchInviteToken = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    inviteTokenHash: v.string(),
    inviteExpiresAt: v.number(),
  },
  handler: async (ctx, { tenantId, ...fields }) => {
    await ctx.db.patch("tenants", tenantId, fields);
  },
});

export const deleteTenant = internalMutation({
  args: {
    tenantId: v.id("tenants"),
  },
  handler: async (ctx, { tenantId }) => {
    const tenant = await ctx.db.get("tenants", tenantId);
    if (!tenant) {
      throw new Error("Tenant not found");
    }

    await ctx.db.delete("tenants", tenantId);
  },
});

export const deleteTenantRuntimeDataBatch = internalMutation({
  args: {
    tenantId: v.id("tenants"),
  },
  handler: async (ctx, { tenantId }) => {
    const deletedCounts: Record<string, number> = {};

    deletedCounts.paymentRecords = await deletePaymentRecordsBatch(
      ctx,
      tenantId,
    );

    for (const table of Object.keys(
      TENANT_INDEX_BY_TABLE,
    ) as TenantScopedTable[]) {
      if (table === "paymentRecords") {
        continue;
      }

      deletedCounts[table] = await deleteByTenantIdBatch(ctx, table, tenantId);
    }

    const domainEvents = await ctx.db
      .query("domainEvents")
      .withIndex("by_tenantId_and_occurredAt", (q) => q.eq("tenantId", tenantId))
      .take(DOMAIN_EVENT_CLEANUP_BATCH_SIZE);
    for (const row of domainEvents) {
      await deleteActivityEventCounts(ctx, row);
      await ctx.db.delete("domainEvents", row._id);
    }
    deletedCounts.domainEvents = domainEvents.length;

    const meetingFormResponses = await ctx.db
      .query("meetingFormResponses")
      .withIndex("by_tenantId_and_fieldKey", (q) => q.eq("tenantId", tenantId))
      .take(CLEANUP_BATCH_SIZE);
    for (const row of meetingFormResponses) {
      await ctx.db.delete("meetingFormResponses", row._id);
    }
    deletedCounts.meetingFormResponses = meetingFormResponses.length;

    const eventTypeFieldCatalog = await ctx.db
      .query("eventTypeFieldCatalog")
      .withIndex("by_tenantId_and_fieldKey", (q) => q.eq("tenantId", tenantId))
      .take(CLEANUP_BATCH_SIZE);
    for (const row of eventTypeFieldCatalog) {
      await ctx.db.delete("eventTypeFieldCatalog", row._id);
    }
    deletedCounts.eventTypeFieldCatalog = eventTypeFieldCatalog.length;

    const hasMore = Object.entries(deletedCounts).some(
      ([table, count]) =>
        count === (table === "domainEvents"
          ? DOMAIN_EVENT_CLEANUP_BATCH_SIZE
          : CLEANUP_BATCH_SIZE),
    );

    return {
      deletedCounts,
      hasMore,
    };
  },
});
