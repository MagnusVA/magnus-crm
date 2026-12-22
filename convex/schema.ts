import { calvanaTables, provider } from "./calvana/schema";
import { businessDayTables } from "./businessDaySchema";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  leadGenAuditMatchSourceValidator,
  leadGenAuditMatchStatusValidator,
  leadGenOriginKindValidator,
  leadGenSourceValidator,
  leadGenWeekdayValidator,
} from "./leadGen/validators";
import {
  attributionResolutionValidator,
  bookingProgramMappingStatusValidator,
  bookedProgramStatusValidator,
  dealAttributionRoleValidator,
  dealAttributionSourceValidator,
} from "./lib/attribution/validators";
import { touchSnapshotValidator } from "./lib/touchValidators";
import {
  lastTouchValidator,
  resparkGroupValidator,
  resparkResultValidator,
} from "./lib/respark/validators";
import { resparkSettingsValidator } from "./lib/respark/settings";
import {
  leadCustomerCustomerStatusValidator,
  leadCustomerLeadStatusValidator,
  leadCustomerLifecycleValidator,
} from "./leadCustomers/validators";
import {
  slackQualificationResultKindValidator,
} from "./operations/validators";
import { dealOutcomeValidator, dealStageValidator } from "./opportunities/stages";
import { portalPasswordHashParamsValidator } from "./lib/linkPortal/validators";
import { leadTypeValidator } from "./lib/leadType";
import {
  dispositionSourceValidator,
  dispositionValidator,
  lifecycleStageEnteredAtValidator,
  lifecycleStageValidator,
} from "./leads/lifecycle";
import { paymentOriginValidator, paymentTypeValidator } from "./lib/paymentTypes";
import { enrollmentStatusValidator } from "./enrollments/validators";
import { socialPlatformValidator } from "./lib/socialPlatform";
import { utmParamsValidator } from "./lib/utmParams";
import { weekdayValidator } from "./lib/workSchedule";
import { operationsReportTables } from "./operations/reports/schema";
import { analyticsPageValidator, analyticsTables } from "./analytics/schema";

import { meetingProjectionTables } from "./operations/meetingProjectionSchema";
import { pipelineTables } from "./pipeline/schema";
import { mcpTables } from "./mcp/schema";
import { mcpReportTables } from "./mcp/reportSchema";
import { writeFamilyValidator } from "./mcp/families";
import { fathomTables } from "./fathom/schema";
import { fathomNonSales, fathomRules } from "./fathom/validators";
import { secondOpinionTables } from "./secondOpinion/schema";
import { callInsightTables } from "./callInsights/schema";
import { callInsightsSettingsValidator } from "./callInsights/validators";
import { endOfDayTables } from "./closer/endOfDaySchema";
import { leadGenShiftTables } from "./leadGen/endOfShiftSchema";
import { contactAgainValidator } from "./lib/contactAgain";

export default defineSchema({
  ...pipelineTables,
  ...calvanaTables,
  ...businessDayTables,
  ...meetingProjectionTables,
  ...operationsReportTables,
  ...analyticsTables,
  ...mcpTables,
  ...mcpReportTables,
  ...fathomTables,
  ...secondOpinionTables,
  ...callInsightTables,
  ...endOfDayTables,
  ...leadGenShiftTables,
  tenants: defineTable({
    // Existing active workspaces use Calendly until an explicit switch.
    bookingProvider: v.optional(provider),
    bookingProviderVersion: v.optional(v.number()),
    newBookingsPaused: v.optional(v.boolean()),
    activityEventCountsVerifiedAt: v.optional(v.number()),
    // Set when the tenant moved to the booking coverage model: explicit Shared
    // cells (sharedProgramEventTypes) and a per-team Shared fallback. Until
    // then the portal uses the legacy rule in lib/attribution/teamEventTypeRoutes.
    bookingCoverageMigratedAt: v.optional(v.number()),
    // Historical event types and reminder metadata are free strings. Keep
    // their extra buckets bounded; overflow leaves the reader on its scan.
    activityEventCountsExtraValues: v.optional(
      v.object({
        values: v.array(v.object({ dimension: v.string(), value: v.string() })),
        overflow: v.boolean(),
      }),
    ),
    // Bounded to the 30 completed business days checked by the mark mutation.
    activityEventCountsVerification: v.optional(
      v.object({
        endDate: v.number(),
        days: v.array(v.number()),
      }),
    ),
    meetingProjectionVersion: v.optional(v.literal(2)),
    businessDay: v.optional(v.object({ timeZone: v.string(), dayStartHour: v.number() })),
    businessDayVersion: v.optional(v.number()),
    businessDayAppliedVersion: v.optional(v.number()),
    // Respark (docs/plans/respark.md §3.3). Defaults in lib/respark/settings.ts.
    respark: v.optional(resparkSettingsValidator),
    leadGenDealsAggregateVerifiedAt: v.optional(v.number()),
    pipelineHealthAggregatesVerifiedAt: v.optional(v.number()),
    // Report pages that read ClickHouse for ranges other than Today, set from
    // the CLI after a parity run (docs/plans/clickhouse-reporting.md §12.1).
    analyticsReports: v.optional(v.array(analyticsPageValidator)),
    // Identity
    companyName: v.string(),
    contactEmail: v.string(),
    workosOrgId: v.string(),
    status: v.union(
      v.literal("pending_signup"),
      v.literal("pending_calendly"),
      v.literal("provisioning_webhooks"),
      v.literal("active"),
      v.literal("calendly_disconnected"),
      v.literal("suspended"),
      v.literal("invite_expired"),
    ),

    // Invite
    inviteTokenHash: v.optional(v.string()),
    inviteExpiresAt: v.number(),
    inviteRedeemedAt: v.optional(v.number()),

    // Metadata
    notes: v.optional(v.string()),
    createdBy: v.string(),
    onboardingCompletedAt: v.optional(v.number()),
    tenantOwnerId: v.optional(v.id("users")),
    // One tenant-wide count target for one Honduras 1am-to-1am business day.
    // Undefined means no team goal configured. Field name retained for migration safety.
    slackQualificationDailyTeamQuota: v.optional(v.number()),
    // Phase 0 Billing Ops release gate. Undefined is treated as disabled.
    billingOpsEnabled: v.optional(v.boolean()),
    // Which roles may use AI assistants over MCP (closer-assistant.md §6.1).
    // Unset means none.
    mcpAccess: v.optional(
      v.object({
        roles: v.array(
          v.union(
            v.literal("tenant_master"),
            v.literal("tenant_admin"),
            v.literal("closer"),
            v.literal("lead_generator"),
          ),
        ),
        changedAt: v.number(),
        changedByUserId: v.id("users"),
        // Admin assistants (admin-assistant.md §4): the roles whose assistants
        // may make changes, and which kinds of change. Unset means none.
        writeRoles: v.optional(
          v.array(v.union(v.literal("tenant_master"), v.literal("tenant_admin"))),
        ),
        writeFamilies: v.optional(v.array(writeFamilyValidator)),
        // When the write switches last changed. A token or plan prepared
        // before then never applies.
        writeChangedAt: v.optional(v.number()),
      }),
    ),
    // Jev's second opinion on recorded calls (closer-assistant.md §6.9).
    // Unset means off.
    secondOpinion: v.optional(
      v.object({
        mode: v.union(v.literal("off"), v.literal("shadow"), v.literal("on")),
        shadowUntil: v.optional(v.number()),
        monthlyCapUsd: v.number(),
        changedAt: v.number(),
        changedByUserId: v.id("users"),
      }),
    ),
    // Call insights: Claude's reading of recorded calls. Unset means off.
    // Its own key, so Second opinion's settings dialog never overwrites it.
    callInsights: v.optional(callInsightsSettingsValidator),
    // How shared Fathom recordings are split (convex/fathom/split.ts). Unset
    // means "manual": no model is called and a person verifies each split.
    // "shadow" runs the three models and keeps their answer without using
    // it; "auto" uses an answer all three agree on. The epoch is bumped
    // whenever "auto" is left, so old automatic splits are never read again.
    fathomSplit: v.optional(
      v.object({
        mode: v.union(v.literal("manual"), v.literal("shadow"), v.literal("auto")),
        epoch: v.number(),
        changedAt: v.number(),
        changedByUserId: v.id("users"),
      }),
    ),
    // Matching rules that act without a person (convex/fathom/rules.ts). Each
    // starts off and is switched on after its dry run has been read.
    fathomRules: v.optional(fathomRules),
    // Contacts whose calls are never sales calls (convex/fathom/nonSales.ts).
    fathomNonSales: v.optional(fathomNonSales),
  })
    .index("by_contactEmail", ["contactEmail"])
    .index("by_workosOrgId", ["workosOrgId"])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: the admin tenant list paginates newest first
    .index("by_status", ["status"])
    .index("by_inviteTokenHash", ["inviteTokenHash"])
    .index("by_status_and_inviteExpiresAt", ["status", "inviteExpiresAt"]),

  users: defineTable({
    tenantId: v.id("tenants"),
    workosUserId: v.string(),
    email: v.string(),
    fullName: v.optional(v.string()),
    role: v.union(
      v.literal("tenant_master"),
      v.literal("tenant_admin"),
      v.literal("closer"),
      v.literal("lead_generator"),
    ),
    calendlyUserUri: v.optional(v.string()),
    calendlyMemberName: v.optional(v.string()), // Denormalized from calendlyOrgMembers for query efficiency

    // Team-member invitation tracking.
    // Set when a tenant admin invites a closer or admin via WorkOS sendInvitation.
    // "pending" = invited but not yet signed up; "accepted" = sign-up complete.
    // Undefined for users created through other flows (e.g. tenant-owner onboarding).
    invitationStatus: v.optional(
      v.union(v.literal("pending"), v.literal("accepted")),
    ),
    // WorkOS invitation ID — used to revoke invitation if user is removed before sign-up.
    workosInvitationId: v.optional(v.string()),
    // Personal Calendly booking page URL used for follow-up scheduling links
    // and, for a closer switched on in Booking > Closer links, the DM portal.
    personalEventTypeUri: v.optional(v.string()),
    // When an admin put this closer's personal link in the DM portal. Unset
    // means off. Cleared when the user is removed or stops being a closer.
    closerLinkInPortalAt: v.optional(v.number()),

    // Team-member avatar fields. Optional by design: WorkOS profile pictures
    // are not guaranteed and custom uploads are user-driven future state.
    customProfilePictureStorageId: v.optional(v.id("_storage")),
    customProfilePictureUploadedAt: v.optional(v.number()),
    profilePictureUrl: v.optional(v.string()),
    profilePictureSyncedAt: v.optional(v.number()),

    // === v0.5b: User Soft Delete ===
    deletedAt: v.optional(v.number()),
    isActive: v.boolean(),
    // === End v0.5b: User Soft Delete ===

    // The human behind this login (docs/plans/phase-1-foundations.md §6.1).
    // Unset until the team member backfill reaches the row.
    teamMemberId: v.optional(v.id("teamMembers")),

    // IANA zone, such as "America/Tegucigalpa". Unset means the tenant's
    // business-day zone (closer-assistant.md §5.9).
    timezone: v.optional(v.string()),
    // An admin blocked this user's AI assistant access (decision 14).
    mcpBlockedAt: v.optional(v.number()),
    mcpBlockedByUserId: v.optional(v.id("users")),
    // When the block last changed, either way. Anything an assistant prepared
    // before then never applies (admin-assistant.md §4).
    mcpBlockChangedAt: v.optional(v.number()),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: the team list shows users in creation order
    .index("by_tenantId", ["tenantId"])
    .index("by_workosUserId", ["workosUserId"])
    .index("by_tenantId_and_email", ["tenantId", "email"])
    .index("by_tenantId_and_calendlyUserUri", ["tenantId", "calendlyUserUri"])
    .index("by_tenantId_and_isActive", ["tenantId", "isActive"])
    .index("by_tenantId_and_teamMemberId", ["tenantId", "teamMemberId"]),

  // One human on a tenant's team, whichever roles they work and whether or not
  // they have a login (CONTEXT.md, "Team member"). The role tables (users,
  // leadGenWorkers, slackUsers, dmClosers) keep their settings and point here
  // through `teamMemberId`, since one human can hold several records of a kind.
  teamMembers: defineTable({
    tenantId: v.id("tenants"),
    displayName: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_tenantId", ["tenantId"]),

  // Team › Review items an admin closed without changing a record ("Not the
  // same", "Keep both", "Leave Slack-only"), so they stay closed. `key` names
  // the item (convex/team/review.ts). Deleting the row reopens it.
  teamReviewDecisions: defineTable({
    tenantId: v.id("tenants"),
    key: v.string(),
    decidedByUserId: v.id("users"),
    decidedAt: v.number(),
  }).index("by_tenantId_and_key", ["tenantId", "key"]),

  leadGenSettings: defineTable({
    tenantId: v.id("tenants"),
    correctionWindowMinutes: v.optional(v.number()),
    rawExportMaxRows: v.number(),
    duplicateDisplayMode: v.union(
      v.literal("show_all"),
      v.literal("group_by_prospect"),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_tenantId", ["tenantId"]),

  leadGenWorkers: defineTable({
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    workosUserId: v.string(),
    displayName: v.optional(v.string()),
    email: v.string(),
    teamId: v.optional(v.id("attributionTeams")),
    customProfilePictureStorageId: v.optional(v.id("_storage")),
    profilePictureUrl: v.optional(v.string()),
    isActive: v.boolean(),
    createdAt: v.number(),
    updatedAt: v.number(),
    // Always the linked user's team member.
    teamMemberId: v.optional(v.id("teamMembers")),
  })
    .index("by_tenantId_and_userId", ["tenantId", "userId"])
    .index("by_tenantId_and_isActive", ["tenantId", "isActive"])
    .index("by_tenantId_and_teamId", ["tenantId", "teamId"])
    .index("by_tenantId_and_teamMemberId", ["tenantId", "teamMemberId"]),

  leadGenWorkerSchedules: defineTable({
    tenantId: v.id("tenants"),
    workerId: v.id("leadGenWorkers"),
    userId: v.id("users"),
    weekday: leadGenWeekdayValidator,
    scheduledHours: v.number(),
    // The business date this row applies from, until the next row for the
    // same weekday (convex/lib/workSchedule.ts, "Dated schedules"). Unset on
    // rows saved before schedules were dated: they apply from the beginning.
    effectiveFrom: v.optional(v.string()),
    updatedByUserId: v.id("users"),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_workerId_and_weekday_and_effectiveFrom", [
      "tenantId",
      "workerId",
      "weekday",
      "effectiveFrom",
    ]),

  slackQualifierSchedules: defineTable({
    tenantId: v.id("tenants"),
    slackUserId: v.string(),
    weekday: weekdayValidator,
    scheduledHours: v.number(),
    // The business date this row applies from, until the next row for the
    // same weekday (convex/lib/workSchedule.ts, "Dated schedules"). Unset on
    // rows saved before schedules were dated: they apply from the beginning.
    effectiveFrom: v.optional(v.string()),
    updatedByUserId: v.id("users"),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_slackUserId_and_weekday_and_effectiveFrom", [
      "tenantId",
      "slackUserId",
      "weekday",
      "effectiveFrom",
    ]),

  dmCloserSchedules: defineTable({
    tenantId: v.id("tenants"),
    dmCloserId: v.id("dmClosers"),
    weekday: weekdayValidator,
    scheduledHours: v.number(),
    // The business date this row applies from, until the next row for the
    // same weekday (convex/lib/workSchedule.ts, "Dated schedules"). Unset on
    // rows saved before schedules were dated: they apply from the beginning.
    effectiveFrom: v.optional(v.string()),
    updatedByUserId: v.id("users"),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_dmCloserId_and_weekday_and_effectiveFrom", [
      "tenantId",
      "dmCloserId",
      "weekday",
      "effectiveFrom",
    ]),

  leadGenProspects: defineTable({
    tenantId: v.id("tenants"),
    firstSource: leadGenSourceValidator,
    latestSource: leadGenSourceValidator,
    dedupeKey: v.string(),
    normalizedHandle: v.string(),
    rawHandle: v.string(),
    profileUrl: v.string(),
    firstCapturedByWorkerId: v.id("leadGenWorkers"),
    firstCapturedAt: v.number(),
    lastSubmittedByWorkerId: v.id("leadGenWorkers"),
    lastSubmittedAt: v.number(),
    latestOriginKind: leadGenOriginKindValidator,
    latestOriginValue: v.optional(v.string()),
    contactAttemptCount: v.number(),
    distinctWorkerCount: v.number(),
    currentAuditMatchId: v.optional(v.id("leadGenAuditMatches")),
    // The person this prospect is (docs/plans/phase-2-person-first.md §3).
    leadId: v.id("leads"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_dedupeKey", ["tenantId", "dedupeKey"])
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"]),

  leadGenSubmissions: defineTable({
    tenantId: v.id("tenants"),
    prospectId: v.id("leadGenProspects"),
    workerId: v.id("leadGenWorkers"),
    userId: v.id("users"),
    teamId: v.optional(v.id("attributionTeams")),
    source: leadGenSourceValidator,
    originKind: leadGenOriginKindValidator,
    originValue: v.optional(v.string()),
    originRankable: v.boolean(),
    clientSubmissionKey: v.optional(v.string()),
    submittedAt: v.number(),
    createdAt: v.number(),
    voidedAt: v.optional(v.number()),
    voidedByUserId: v.optional(v.id("users")),
    voidReason: v.optional(v.string()),
  })
    .index("by_tenantId_and_submittedAt", ["tenantId", "submittedAt"])
    .index("by_tenantId_and_workerId_and_submittedAt", [
      "tenantId",
      "workerId",
      "submittedAt",
    ])
    .index("by_tenantId_and_teamId_and_submittedAt", [
      "tenantId",
      "teamId",
      "submittedAt",
    ])
    .index("by_tenantId_and_source_and_submittedAt", [
      "tenantId",
      "source",
      "submittedAt",
    ])
    .index("by_tenantId_and_prospectId_and_submittedAt", [
      "tenantId",
      "prospectId",
      "submittedAt",
    ])
    .index("by_tenantId_and_prospectId_and_workerId", [
      "tenantId",
      "prospectId",
      "workerId",
    ])
    .index("by_tenantId_and_workerId_and_clientSubmissionKey", [
      "tenantId",
      "workerId",
      "clientSubmissionKey",
    ]),

  leadGenDailyStats: defineTable({
    tenantId: v.id("tenants"),
    statKey: v.string(),
    dayKey: v.string(),
    workerId: v.id("leadGenWorkers"),
    userId: v.id("users"),
    teamId: v.optional(v.id("attributionTeams")),
    source: leadGenSourceValidator,
    submissions: v.number(),
    uniqueProspectsSubmitted: v.number(),
    duplicateProspectSubmissions: v.number(),
    scheduledHours: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_statKey", ["tenantId", "statKey"])
    .index("by_tenantId_and_dayKey", ["tenantId", "dayKey"])
    .index("by_tenantId_and_workerId_and_dayKey", [
      "tenantId",
      "workerId",
      "dayKey",
    ])
    .index("by_tenantId_and_teamId_and_dayKey", [
      "tenantId",
      "teamId",
      "dayKey",
    ])
    .index("by_tenantId_and_source_and_dayKey", [
      "tenantId",
      "source",
      "dayKey",
    ]),

  leadGenOriginPreviews: defineTable({
    tenantId: v.id("tenants"),
    originKey: v.string(),
    url: v.string(),
    status: v.union(v.literal("pending"), v.literal("ready"), v.literal("unavailable")),
    authorName: v.optional(v.string()),
    handle: v.optional(v.string()),
    caption: v.optional(v.string()),
    postedOn: v.optional(v.string()),
    thumbnailStorageId: v.optional(v.id("_storage")),
    attempts: v.number(),
    requestedAt: v.number(),
    fetchedAt: v.optional(v.number()),
  }).index("by_tenantId_and_originKey", ["tenantId", "originKey"]),

  leadGenOriginStats: defineTable({
    tenantId: v.id("tenants"),
    originKey: v.string(),
    dayKey: v.string(),
    source: leadGenSourceValidator,
    originKind: leadGenOriginKindValidator,
    originValue: v.string(),
    submissions: v.number(),
    uniqueProspectsSubmitted: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_dayKey", ["tenantId", "dayKey"])
    .index("by_tenantId_and_originKey_and_dayKey", [
      "tenantId",
      "originKey",
      "dayKey",
    ])
    .index("by_tenantId_and_source_and_dayKey", [
      "tenantId",
      "source",
      "dayKey",
    ]),

  leadGenTeamOriginStats: defineTable({
    tenantId: v.id("tenants"),
    statKey: v.string(),
    dayKey: v.string(),
    teamId: v.optional(v.id("attributionTeams")),
    source: leadGenSourceValidator,
    originKind: leadGenOriginKindValidator,
    originKey: v.string(),
    originValue: v.string(),
    submissions: v.number(),
    uniqueProspectsSubmitted: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_statKey", ["tenantId", "statKey"])
    .index("by_tenantId_and_dayKey", ["tenantId", "dayKey"])
    .index("by_tenantId_and_teamId_and_dayKey", [
      "tenantId",
      "teamId",
      "dayKey",
    ])
    .index("by_tenantId_and_source_and_dayKey", [
      "tenantId",
      "source",
      "dayKey",
    ])
    .index("by_tenantId_and_teamId_and_source_and_dayKey", [
      "tenantId",
      "teamId",
      "source",
      "dayKey",
    ]),

  leadGenAuditMatches: defineTable({
    tenantId: v.id("tenants"),
    prospectId: v.id("leadGenProspects"),
    leadId: v.id("leads"),
    opportunityId: v.optional(v.id("opportunities")),
    matchSource: leadGenAuditMatchSourceValidator,
    matchStatus: leadGenAuditMatchStatusValidator,
    matchedVia: v.literal("social_handle"),
    normalizedHandle: v.string(),
    createdByUserId: v.optional(v.id("users")),
    rejectedByUserId: v.optional(v.id("users")),
    rejectedAt: v.optional(v.number()),
    rejectionReason: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: the audit view takes the 25 newest matches
    .index("by_tenantId_and_prospectId", ["tenantId", "prospectId"])
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"])
    .index("by_tenantId_and_opportunityId", ["tenantId", "opportunityId"])
    .index("by_tenantId_and_prospectId_and_leadId", [
      "tenantId",
      "prospectId",
      "leadId",
    ]),

  // A lead generator's flag on one of their own captures, for an admin to
  // review (docs/plans/lead-gen-assistant.md, "Release 2"). One per capture,
  // ever. A void closes it; an admin can dismiss it with a note.
  leadGenCaptureFlags: defineTable({
    tenantId: v.id("tenants"),
    submissionId: v.id("leadGenSubmissions"),
    workerId: v.id("leadGenWorkers"),
    createdByUserId: v.id("users"),
    reason: v.string(),
    createdAt: v.number(),
    state: v.union(v.literal("open"), v.literal("voided"), v.literal("dismissed")),
    resolvedAt: v.optional(v.number()),
    resolvedByUserId: v.optional(v.id("users")),
    resolutionNote: v.optional(v.string()),
  })
    .index("by_tenantId_and_submissionId", ["tenantId", "submissionId"])
    .index("by_tenantId_and_state_and_createdAt", ["tenantId", "state", "createdAt"]),

  leadGenCorrectionEvents: defineTable({
    tenantId: v.id("tenants"),
    targetType: v.union(
      v.literal("prospect"),
      v.literal("submission"),
      v.literal("audit_match"),
    ),
    targetId: v.string(),
    correctionKind: v.union(
      v.literal("edited"),
      v.literal("voided"),
      v.literal("match_rejected"),
      v.literal("match_accepted"),
    ),
    reason: v.string(),
    beforeSnapshot: v.string(),
    afterSnapshot: v.string(),
    correctedByUserId: v.id("users"),
    correctedAt: v.number(),
  }),

  rawWebhookEvents: defineTable({
    tenantId: v.id("tenants"),
    calendlyEventUri: v.string(),
    eventType: v.string(),
    payload: v.string(),
    processed: v.boolean(),
    occurredAt: v.optional(v.number()),
    processingReason: v.optional(v.string()),
    receivedAt: v.number(),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: maintenance reads the newest event per scheduled event first
    .index("by_tenantId_and_eventType", ["tenantId", "eventType"])
    .index("by_tenantId_and_receivedAt", ["tenantId", "receivedAt"])
    .index("by_processed_and_receivedAt", ["processed", "receivedAt"])
    .index("by_tenantId_and_processed_and_eventType", ["tenantId", "processed", "eventType"])
    .index("by_tenantId_and_eventType_and_calendlyEventUri", [
      "tenantId",
      "eventType",
      "calendlyEventUri",
    ]),

  calendlyOrgMembers: defineTable({
    tenantId: v.id("tenants"),
    calendlyUserUri: v.string(),
    email: v.string(),
    name: v.optional(v.string()),
    calendlyRole: v.optional(v.string()),
    matchedUserId: v.optional(v.id("users")),
    lastSyncedAt: v.number(),
  })
    .index("by_tenantId_and_calendlyUserUri", ["tenantId", "calendlyUserUri"])
    .index("by_tenantId_and_matchedUserId", ["tenantId", "matchedUserId"])
    .index("by_tenantId_and_lastSyncedAt", ["tenantId", "lastSyncedAt"]),

  leads: defineTable({
    tenantId: v.id("tenants"),
    // Widened for Slack-qualified leads. Calendly-created leads still write
    // email; Slack-created leads may begin with only name + social handle.
    email: v.optional(v.string()),
    fullName: v.optional(v.string()),
    phone: v.optional(v.string()),
    // Captured by Slack qualification. Optional for existing and non-Slack leads.
    country: v.optional(v.string()),
    leadType: v.optional(leadTypeValidator),
    customFields: v.optional(v.record(v.string(), v.string())),
    customFieldLabels: v.optional(v.record(v.string(), v.string())),
    firstSeenAt: v.number(),
    updatedAt: v.number(),

    // === Feature E: Lead Lifecycle Status & Merge Tracking ===
    // Status for lead merge and conversion tracking.
    // "active" = normal operating state (default for all existing + new leads).
    // "merged" = this lead was merged into another lead; mergedIntoLeadId points to the target.
    // "converted" = the person has an enrollment, so is a customer
    // (docs/plans/phase-4-customers.md §4.2).
    status: v.union(
      v.literal("active"),
      v.literal("converted"),
      v.literal("merged"),
    ),

    // When status === "merged", points to the lead this was merged into.
    // Undefined for active and converted leads.
    mergedIntoLeadId: v.optional(v.id("leads")),

    // Denormalized social handles for display in lead info panels.
    // Updated when leadIdentifier records change. Array of { type, handle } pairs.
    socialHandles: v.optional(
      v.array(
        v.object({
          type: v.string(),
          handle: v.string(),
        }),
      ),
    ),

    // === Feature C: Lead Search ===
    // Denormalized full-text search field built from lead fields and
    // identifier values. Updated by the pipeline and lead mutations.
    searchText: v.optional(v.string()),
    // === End Feature C ===
    // === End Feature E ===

    // === NIM-17: Operations redesign ===
    // Manual classification of where the lead originally came from.
    // Set by DM closers in the link portal (Phase 5), shown in Booked Calls
    // booking rows and lead detail pages.
    initialSource: v.optional(
      v.union(v.literal("cta"), v.literal("inbound"), v.literal("wechat")),
    ),
    // The lead's self-reported income, entered by DM closers in the portal.
    // Plain numeric field; unrelated to paymentRecords / cash collected.
    selfReportedIncome: v.optional(v.number()),
    // === End NIM-17 ===

    // === Phase 1: lifecycle stage and disposition ===
    // docs/plans/phase-1-foundations.md §3-§4. Every person has a stage and a
    // disposition; a merged lead keeps the ones it had when it merged.
    // `status` keeps `merged` as the identity flag.
    lifecycleStage: lifecycleStageValidator,
    lifecycleStageEnteredAt: lifecycleStageEnteredAtValidator,
    disposition: dispositionValidator,
    dispositionSetAt: v.optional(v.number()),
    dispositionSource: v.optional(dispositionSourceValidator),
    dispositionReason: v.optional(v.string()),
    // When an admin last moved the stage back (plan §4.3). The lifecycle
    // assert then stops comparing the stage with the lead's records.
    lifecycleStageMovedBackAt: v.optional(v.number()),
    // === End Phase 1 ===

    // The person's first touch, set once from the earliest touch event, and
    // their latest (docs/plans/phase-3-attribution.md §4.5). Optional: a
    // person is inserted before the event that touches them.
    firstTouch: v.optional(touchSnapshotValidator),
    latestTouch: v.optional(touchSnapshotValidator),

    // Respark (docs/plans/respark.md §3.1, §4.3, §4.4). `lastTouch` is the
    // newest touch of any kind; inactive is worked out from it at read time
    // and never stored. `resparkGroup` is the pool part, before any time
    // rule. Both are kept by `refreshResparkState`.
    lastTouch: v.optional(lastTouchValidator),
    resparkGroup: v.optional(resparkGroupValidator),
    // The team of the first capture (2026-10-25): each lead gen team works
    // only its own people. None for people no team captured.
    resparkTeamId: v.optional(v.id("attributionTeams")),

    // The date this person asked to be contacted again
    // (convex/lib/contactAgain.ts). While it is ahead, no respark claim picks
    // them. Cleared when they become a customer or do not contact.
    contactAgain: v.optional(contactAgainValidator),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: identity resolution scans the 50 newest leads
    .index("by_tenantId", ["tenantId"])
    .index("by_tenantId_and_email", ["tenantId", "email"])
    .index("by_tenantId_and_status", ["tenantId", "status"])
    // The respark pool, read one bucket at a time (plan §4.4). A missing
    // `lastTouch` sorts below every time, and such a person is `out`.
    .index("by_tenantId_and_resparkGroup_and_lastTouchAt", [
      "tenantId",
      "resparkGroup",
      "lastTouch.occurredAt",
    ])
    // A team's pool, read one group at a time, oldest first.
    .index("by_tenantId_and_resparkTeamId_and_resparkGroup_and_lastTouchAt", [
      "tenantId",
      "resparkTeamId",
      "resparkGroup",
      "lastTouch.occurredAt",
    ])
    // A team's people with a contact-again date, so the pool counts can
    // leave out the ones whose date is still ahead.
    .index("by_tenantId_and_resparkTeamId_and_contactAgainAt", [
      "tenantId",
      "resparkTeamId",
      "contactAgain.at",
    ])
    .searchIndex("search_leads", {
      searchField: "searchText",
      filterFields: ["tenantId", "status"],
    }),

  // Respark (docs/plans/respark.md §3.2). A batch a lead generator asked for,
  // held until the business day it was created in ends.
  resparkBatches: defineTable({
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    workerId: v.id("leadGenWorkers"),
    createdAt: v.number(),
    heldUntil: v.number(),
    // The people it got, and the batch size setting when it was asked for.
    size: v.number(),
    requestedSize: v.number(),
    // When the last person in it was worked.
    completedAt: v.optional(v.number()),
    // The lead gen team whose pool it came from (2026-10-25); none on
    // batches from before team pools.
    teamId: v.optional(v.id("attributionTeams")),
  }).index("by_tenantId_and_userId_and_createdAt", ["tenantId", "userId", "createdAt"]),

  // One per person in a batch. An unworked item in an unexpired batch is the
  // hold. Items stay on the person they were made for, through merges.
  resparkBatchItems: defineTable({
    tenantId: v.id("tenants"),
    batchId: v.id("resparkBatches"),
    leadId: v.id("leads"),
    userId: v.id("users"),
    workerId: v.id("leadGenWorkers"),
    position: v.number(),
    // 1 to 5, the bucket the person was in when held (plan §4.4).
    bucket: v.number(),
    heldUntil: v.number(),
    result: v.optional(resparkResultValidator),
    workedAt: v.optional(v.number()),
    // The respark touch, for Resparked and Not a fit.
    eventId: v.optional(v.id("domainEvents")),
  })
    .index("by_batchId_and_position", ["batchId", "position"])
    .index("by_tenantId_and_leadId_and_heldUntil", ["tenantId", "leadId", "heldUntil"])
    // The hold and skip checks, and the respark evidence and credit, read
    // only the items with the result they need.
    .index("by_tenantId_and_leadId_and_result_and_heldUntil", ["tenantId", "leadId", "result", "heldUntil"])
    .index("by_tenantId_and_leadId_and_result_and_workedAt", ["tenantId", "leadId", "result", "workedAt"])
    .index("by_tenantId_and_workerId_and_workedAt", ["tenantId", "workerId", "workedAt"])
    .index("by_tenantId_and_workedAt", ["tenantId", "workedAt"]),

  // === Feature E: Multi-Identifier Lead Model ===
  leadIdentifiers: defineTable({
    tenantId: v.id("tenants"),
    leadId: v.id("leads"),
    type: v.union(
      v.literal("email"),
      v.literal("phone"),
      ...socialPlatformValidator.members,
    ),
    value: v.string(), // Normalized: lowercased, trimmed, @ stripped, E.164 for phone
    rawValue: v.string(), // Original value as received from the source
    source: v.union(
      v.literal("calendly_booking"), // Extracted from a Calendly webhook payload
      v.literal("calvana_booking"),
      v.literal("manual_entry"), // Manually entered by a CRM user (Feature C)
      v.literal("merge"), // Created during a lead merge operation (Feature C)
      v.literal("side_deal"), // Created during manual side-deal opportunity entry
      v.literal("slack_qualified"), // Created from Slack /qualify-lead
      v.literal("lead_gen"), // Created from a lead gen capture
      v.literal("dm_portal"), // Created from a DM portal link copy
    ),
    sourceMeetingId: v.optional(v.id("meetings")), // Which meeting provided this identifier
    confidence: v.union(
      v.literal("verified"), // Direct input by the lead (email from Calendly, phone from Calendly)
      v.literal("inferred"), // Extracted from a form field via customFieldMappings
      v.literal("suggested"), // Heuristic/AI suggestion, unconfirmed
    ),
    createdAt: v.number(), // Unix ms, for sorting and auditing
  })
    .index("by_tenantId_and_type_and_value", ["tenantId", "type", "value"])
    .index("by_leadId", ["leadId"])
    .index("by_tenantId_and_value", ["tenantId", "value"]),
  // === End Feature E ===

  // === Feature C: Lead Merge Audit Trail ===
  leadMergeHistory: defineTable({
    tenantId: v.id("tenants"),
    sourceLeadId: v.id("leads"),
    targetLeadId: v.id("leads"),
    mergedByUserId: v.id("users"),
    mergedAt: v.number(),
    identifiersMoved: v.number(),
    opportunitiesMoved: v.number(),
    meetingsMoved: v.number(),
  })
    .index("by_tenantId", ["tenantId"])
    .index("by_sourceLeadId", ["sourceLeadId"])
    .index("by_targetLeadId", ["targetLeadId"]),
  // === End Feature C ===

  // === NIM-17: Lead notes ===
  // Free-form notes on a lead. Written by DM closers from the link portal
  // (authorKind "dm_closer" + dmCloserId) today; authorKind "user" + userId
  // keeps the door open for workspace-side notes later. Soft-deleted via
  // deletedAt so portal edits/deletions stay auditable.
  leadNotes: defineTable({
    tenantId: v.id("tenants"),
    leadId: v.id("leads"),
    content: v.string(),
    createdAt: v.number(),
    editedAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    authorKind: v.union(v.literal("dm_closer"), v.literal("user")),
    dmCloserId: v.optional(v.id("dmClosers")),
    userId: v.optional(v.id("users")),
  })
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"])
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"]),
  // === End NIM-17 ===

  leadCustomerSearchRows: defineTable({
    tenantId: v.id("tenants"),
    leadId: v.id("leads"),
    lifecycle: leadCustomerLifecycleValidator,
    isSearchVisible: v.boolean(),
    leadStatus: leadCustomerLeadStatusValidator,
    customerStatus: v.optional(leadCustomerCustomerStatusValidator),
    displayName: v.string(),
    email: v.optional(v.string()),
    phone: v.optional(v.string()),
    primaryIdentifier: v.optional(v.string()),
    searchText: v.string(),
    opportunityCount: v.number(),
    wonOpportunityCount: v.number(),
    meetingCount: v.number(),
    latestMeetingAt: v.optional(v.number()),
    latestActivityAt: v.number(),
    firstSeenAt: v.number(),
    convertedAt: v.optional(v.number()),
    totalPaidMinor: v.optional(v.number()),
    paymentCurrency: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"])
    .index("by_tenantId_and_isSearchVisible_and_latestActivityAt", [
      "tenantId",
      "isSearchVisible",
      "latestActivityAt",
    ])
    .index("by_tenantId_visible_lifecycle_latestActivityAt", [
      "tenantId",
      "isSearchVisible",
      "lifecycle",
      "latestActivityAt",
    ])
    .index("by_tenantId_visible_lifecycle_firstSeenAt", [
      "tenantId",
      "isSearchVisible",
      "lifecycle",
      "firstSeenAt",
    ])
    .searchIndex("search_lead_customer_entities", {
      searchField: "searchText",
      filterFields: [
        "tenantId",
        "isSearchVisible",
        "lifecycle",
        "leadStatus",
        "customerStatus",
      ],
    }),

  // Shared tenant DM team registry. The table name is retained for migration
  // safety; it is used by both DM attribution links and Lead Gen Ops reporting.
  attributionTeams: defineTable({
    tenantId: v.id("tenants"),
    slug: v.string(),
    displayName: v.string(),
    utmSource: v.string(),
    normalizedUtmSource: v.string(),
    isActive: v.boolean(),
    // NIM-17: per-team daily booked-calls goal for the Booked Calls page.
    // Cleared (undefined) when no goal is configured.
    bookingDailyQuota: v.optional(v.number()),
    // Booking coverage: whether cells without a route of their own use the
    // Shared cell. Read as true when absent on a migrated tenant.
    usesSharedEventTypes: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: team lists show teams in creation order
    .index("by_tenantId", ["tenantId"])
    .index("by_tenantId_and_normalizedUtmSource", [
      "tenantId",
      "normalizedUtmSource",
    ]),

  dmClosers: defineTable({
    tenantId: v.id("tenants"),
    teamId: v.id("attributionTeams"),
    slug: v.string(),
    displayName: v.string(),
    utmMedium: v.string(),
    normalizedUtmMedium: v.string(),
    userId: v.optional(v.id("users")),
    isActive: v.boolean(),
    // NIM-17: per-DM-closer hourly contract rate in minor currency units
    // (e.g. cents). Used for booked/hr cost columns on the Booked Calls page.
    hourlyRateMinor: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    // The linked user's team member when `userId` is set, else its own.
    teamMemberId: v.optional(v.id("teamMembers")),
  })
    .index("by_tenantId_and_teamId", ["tenantId", "teamId"])
    .index("by_tenantId_and_normalizedUtmMedium", [
      "tenantId",
      "normalizedUtmMedium",
    ])
    .index("by_tenantId_and_userId", ["tenantId", "userId"])
    .index("by_tenantId_and_teamMemberId", ["tenantId", "teamMemberId"]),

  // Routes a DM team's portal links for one program and scheduling mode to a
  // specific Calendly event type (usually a round-robin pool of closers).
  // A team with no rows uses the shared event types: portal-ready event types
  // that no team is routed to. The event type keeps its own program mapping,
  // so webhook program resolution does not read this table.
  teamProgramEventTypes: defineTable({
    tenantId: v.id("tenants"),
    teamId: v.id("attributionTeams"),
    programId: v.id("tenantPrograms"),
    mode: v.union(v.literal("normal"), v.literal("extended")),
    eventTypeConfigId: v.id("eventTypeConfigs"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_teamId_and_programId_and_mode", [
      "tenantId",
      "teamId",
      "programId",
      "mode",
    ])
    .index("by_tenantId_and_eventTypeConfigId", [
      "tenantId",
      "eventTypeConfigId",
    ]),

  // The Shared column of booking coverage: one event type per program and
  // scheduling mode, used by every team whose own cell is empty and that
  // uses Shared. Like team routes, it never changes a booking's program.
  sharedProgramEventTypes: defineTable({
    tenantId: v.id("tenants"),
    programId: v.id("tenantPrograms"),
    mode: v.union(v.literal("normal"), v.literal("extended")),
    eventTypeConfigId: v.id("eventTypeConfigs"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_programId_and_mode", [
      "tenantId",
      "programId",
      "mode",
    ])
    .index("by_tenantId_and_eventTypeConfigId", [
      "tenantId",
      "eventTypeConfigId",
    ]),

  linkPortalConfigs: defineTable({
    tenantId: v.id("tenants"),
    publicSlug: v.string(),
    isEnabled: v.boolean(),
    passwordHash: v.optional(v.string()),
    passwordSalt: v.optional(v.string()),
    passwordHashParams: v.optional(portalPasswordHashParamsValidator),
    passwordSetAt: v.optional(v.number()),
    passwordRotatedAt: v.optional(v.number()),
    sessionVersion: v.number(),
    sessionTtlSeconds: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId", ["tenantId"])
    .index("by_publicSlug", ["publicSlug"]),

  linkPortalCampaignPresets: defineTable({
    tenantId: v.id("tenants"),
    slug: v.string(),
    label: v.string(),
    utmCampaign: v.string(),
    normalizedUtmCampaign: v.string(),
    isDefault: v.boolean(),
    isActive: v.boolean(),
    sortOrder: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_isActive", ["tenantId", "isActive"])
    .index("by_tenantId_and_normalizedUtmCampaign", [
      "tenantId",
      "normalizedUtmCampaign",
    ]),

  linkPortalAuthAttempts: defineTable({
    tenantId: v.id("tenants"),
    publicSlug: v.string(),
    ipHash: v.string(),
    failedCount: v.number(),
    windowStartedAt: v.number(),
    lockedUntil: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_ipHash", ["tenantId", "ipHash"]),

  linkPortalCopyEvents: defineTable({
    tenantId: v.id("tenants"),
    sessionIdHash: v.string(),
    eventTypeConfigId: v.optional(v.id("eventTypeConfigs")),
    bookingProgramId: v.optional(v.id("tenantPrograms")),
    calvanaFormId: v.optional(v.string()),
    calvanaFormName: v.optional(v.string()),
    bookingProviderVersion: v.optional(v.number()),
    requestId: v.optional(v.string()),
    urlFingerprint: v.optional(v.string()),
    attributionTeamId: v.id("attributionTeams"),
    dmCloserId: v.id("dmClosers"),
    campaignPresetId: v.id("linkPortalCampaignPresets"),
    utmCampaign: v.string(),
    copiedAt: v.number(),
    // The person the link was copied for. Copies made before
    // docs/plans/phase-2-person-first.md §4.3 shipped have none (D7).
    leadId: v.optional(v.id("leads")),
    // A closer link: the phone closer whose personal calendar was copied.
    // Audit only, never credit (credit is the booking's dealAttributions).
    linkHostUserId: v.optional(v.id("users")),
  })
    .index("by_tenantId_and_sessionIdHash_and_requestId", ["tenantId", "sessionIdHash", "requestId"])
    .index("by_tenantId_and_copiedAt", ["tenantId", "copiedAt"])
    .index("by_tenantId_and_leadId_and_copiedAt", [
      "tenantId",
      "leadId",
      "copiedAt",
    ]),

  // NIM-17 Phase 5: audit trail + rate-limit window for lead profile edits
  // (initialSource / selfReportedIncome) made from the shared-password DM
  // closer portal. sessionIdHash mirrors linkPortalCopyEvents auditing.
  linkPortalLeadEdits: defineTable({
    tenantId: v.id("tenants"),
    leadId: v.id("leads"),
    dmCloserId: v.id("dmClosers"),
    sessionIdHash: v.string(),
    createdAt: v.number(),
    changedFields: v.array(v.string()),
  })
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"])
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"]),

  opportunities: defineTable({
    tenantId: v.id("tenants"),
    leadId: v.id("leads"),
    assignedCloserId: v.optional(v.id("users")),
    hostCalendlyUserUri: v.optional(v.string()),
    hostCalendlyEmail: v.optional(v.string()),
    hostCalendlyName: v.optional(v.string()),
    eventTypeConfigId: v.optional(v.id("eventTypeConfigs")),
    // The deal stage and outcome (convex/opportunities/stages.ts). Only
    // transitionOpportunity, through the stage machine, and the inserts
    // write them (docs/plans/phase-5-deal-status.md §4).
    stage: dealStageValidator,
    outcome: dealOutcomeValidator,
    // Widened for side-deals rollout. Undefined legacy rows normalize to
    // "calendly" until the production backfill is verified and schema narrows.
    source: v.optional(
      v.union(
        v.literal("calendly"),
        v.literal("calvana"),
        v.literal("side_deal"),
        v.literal("slack_qualified"),
      ),
    ),
    // Slack attribution. Keep immutable Slack IDs here and render display names
    // through the normalized slackUsers directory.
    qualifiedBy: v.optional(
      v.object({
        slackUserId: v.string(),
        slackTeamId: v.string(),
        submittedAt: v.number(),
      }),
    ),
    // Idempotency key for manual opportunity creation. Undefined for Calendly rows.
    manualCreationKey: v.optional(v.string()),
    calendlyEventUri: v.optional(v.string()),
    // Denormalized meeting references for query efficiency
    latestMeetingId: v.optional(v.id("meetings")),
    latestMeetingAt: v.optional(v.number()),
    nextMeetingId: v.optional(v.id("meetings")), // Soonest "scheduled" meeting by scheduledAt
    nextMeetingAt: v.optional(v.number()),
    cancellationReason: v.optional(v.string()),
    canceledBy: v.optional(v.string()),
    notes: v.optional(v.string()),
    lostReason: v.optional(v.string()),
    lostAt: v.optional(v.number()),
    paymentReceivedAt: v.optional(v.number()),
    lostByUserId: v.optional(v.id("users")),
    // Denormalized cross-source activity timestamp for entity-browse sorting.
    // Backfilled for legacy rows before this becomes required.
    latestActivityAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    // UTM attribution from the first booking that created this opportunity.
    // Subsequent follow-up bookings do NOT overwrite this field.
    // Undefined for opportunities created before UTM tracking was enabled.
    utmParams: v.optional(utmParamsValidator),
    firstBookingProgramId: v.optional(v.id("tenantPrograms")),
    firstBookingProgramName: v.optional(v.string()),
    firstBookingProgramMappingStatus: v.optional(bookedProgramStatusValidator),
    soldProgramId: v.optional(v.id("tenantPrograms")),
    soldProgramName: v.optional(v.string()),
    firstBookedAt: v.optional(v.number()),
    firstMeetingId: v.optional(v.id("meetings")),
    firstMeetingAt: v.optional(v.number()),
    qualifiedAt: v.optional(v.number()),

    // === Feature E: Potential Duplicate Detection ===
    // When the pipeline detects a fuzzy match during identity resolution,
    // it creates a new lead but stores the ID of the suspected duplicate lead here.
    // Surfaces as a banner on the meeting detail page: "This lead might be the same as [Name]."
    // Cleared when a merge is performed (Feature C) or manually dismissed.
    potentialDuplicateLeadId: v.optional(v.id("leads")),
    // === End Feature E ===

    // The person's first and latest touch when this deal was created. Never
    // changed afterwards (docs/plans/phase-3-attribution.md §4.2).
    firstTouch: v.optional(touchSnapshotValidator),
    latestTouch: v.optional(touchSnapshotValidator),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: the opportunity list paginates newest first
    .index("by_tenantId", ["tenantId"])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: lead views take the newest opportunities first
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"])
    .index("by_tenantId_and_leadId_and_createdAt", ["tenantId", "leadId", "createdAt"])
    // Whether a person has an open deal, in one read (respark plan §3.1).
    .index("by_tenantId_and_leadId_and_outcome", ["tenantId", "leadId", "outcome"])
    .index("by_tenantId_and_potentialDuplicateLeadId", [
      "tenantId",
      "potentialDuplicateLeadId",
    ])
    .index("by_tenantId_and_eventTypeConfigId", [
      "tenantId",
      "eventTypeConfigId",
    ])
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"])
    .index("by_tenantId_and_assignedCloserId_and_createdAt", [
      "tenantId",
      "assignedCloserId",
      "createdAt",
    ])
    .index("by_tenantId_and_manualCreationKey", [
      "tenantId",
      "manualCreationKey",
    ])
    .index("by_tenantId_and_source_and_createdAt", [
      "tenantId",
      "source",
      "createdAt",
    ])
    .index("by_tenantId_and_source_and_qualifiedAt", [
      "tenantId",
      "source",
      "qualifiedAt",
    ])
    .index("by_tenantId_and_soldProgramId_and_qualifiedAt", [
      "tenantId",
      "soldProgramId",
      "qualifiedAt",
    ])
    .index("by_tenantId_and_firstMeetingAt", ["tenantId", "firstMeetingAt"])
    // The stage indexes, each in place of a status index
    // (docs/plans/phase-5-deal-status.md §3.1). Two drop the "_and_"s, since
    // Convex caps an index name at 64 characters.
    .index("by_tenantId_leadId_source_stage_outcome_createdAt", [
      "tenantId",
      "leadId",
      "source",
      "stage",
      "outcome",
      "createdAt",
    ])
    .index("by_source_and_stage_and_createdAt", ["source", "stage", "createdAt"])
    .index("by_tenantId_and_source_and_stage_and_createdAt", [
      "tenantId",
      "source",
      "stage",
      "createdAt",
    ])
    .index("by_tenantId_assignedCloserId_stage_outcome_createdAt", [
      "tenantId",
      "assignedCloserId",
      "stage",
      "outcome",
      "createdAt",
    ])
    .index("by_tenantId_and_stage_and_outcome_and_createdAt", [
      "tenantId",
      "stage",
      "outcome",
      "createdAt",
    ])
    // Losses read from their activity: the Slack expiry keeps a deal's earlier activity time, so its losses drop out of
    // a recent range (docs/plans/phase-5-deal-status.md §3.1).
    .index("by_tenantId_and_stage_and_outcome_and_latestActivityAt", [
      "tenantId",
      "stage",
      "outcome",
      "latestActivityAt",
    ]),

  opportunitySearch: defineTable({
    tenantId: v.id("tenants"),
    opportunityId: v.id("opportunities"),
    leadId: v.id("leads"),
    assignedCloserId: v.optional(v.id("users")),
    source: v.union(
      v.literal("calendly"),
      v.literal("calvana"),
      v.literal("side_deal"),
      v.literal("slack_qualified"),
    ),
    latestActivityAt: v.number(),
    searchText: v.string(),
    updatedAt: v.number(),
  })
    .index("by_opportunityId", ["opportunityId"])
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"])
    .searchIndex("search_opportunities", {
      searchField: "searchText",
      filterFields: [
        "tenantId",
        "source",
        "assignedCloserId",
      ],
    }),

  // Credit: one row per deal, role and team member, and for the roles a
  // booking credits, one per booking (docs/plans/phase-3-attribution.md §3.1).
  // Rows are only added; reassigning a meeting adds a closer row.
  dealAttributions: defineTable({
    tenantId: v.id("tenants"),
    opportunityId: v.id("opportunities"),
    role: dealAttributionRoleValidator,
    // The human credited. Every role but dm_team.
    teamMemberId: v.optional(v.id("teamMembers")),
    // The team credited. dm_team only.
    teamId: v.optional(v.id("attributionTeams")),
    source: dealAttributionSourceValidator,
    // The booking or meeting the row came from, and its scheduled time, which
    // no code changes after the meeting is inserted.
    meetingId: v.optional(v.id("meetings")),
    meetingScheduledAt: v.optional(v.number()),
    // When the fact happened: the capture, the qualification, the booking
    // (the meeting's createdAt) or the reassignment.
    attributedAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_tenantId_and_opportunityId_and_role", [
      "tenantId",
      "opportunityId",
      "role",
    ])
    .index("by_tenantId_and_meetingId", ["tenantId", "meetingId"])
    .index("by_tenantId_and_source_kind_and_attributedAt", [
      "tenantId", "source.kind", "attributedAt",
    ])
    .index("by_tenantId_and_role_and_attributedAt", [
      "tenantId",
      "role",
      "attributedAt",
    ])
    .index("by_tenantId_and_role_and_teamMemberId_and_meetingScheduledAt", [
      "tenantId",
      "role",
      "teamMemberId",
      "meetingScheduledAt",
    ])
    .index("by_tenantId_and_role_and_teamId_and_meetingScheduledAt", [
      "tenantId",
      "role",
      "teamId",
      "meetingScheduledAt",
    ]),

  slackQualificationEvents: defineTable({
    tenantId: v.id("tenants"),
    installationId: v.id("slackInstallations"),
    leadId: v.optional(v.id("leads")),
    opportunityId: v.optional(v.id("opportunities")),
    resultKind: slackQualificationResultKindValidator,
    qualifiedBy: v.object({
      slackUserId: v.string(),
      slackTeamId: v.string(),
      submittedAt: v.number(),
    }),
    slackUserId: v.string(),
    slackTeamId: v.string(),
    fullNameSnapshot: v.string(),
    platform: socialPlatformValidator,
    handleSnapshot: v.string(),
    // Submitted form values. Optional because events before 2026-10 lack them.
    countrySnapshot: v.optional(v.string()),
    leadTypeSnapshot: v.optional(leadTypeValidator),
    submittedAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_tenantId_and_submittedAt", ["tenantId", "submittedAt"])
    .index("by_tenantId_and_slackUserId_and_submittedAt", [
      "tenantId",
      "slackUserId",
      "submittedAt",
    ])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: attribution reads the newest event
    .index("by_tenantId_and_opportunityId", [
      "tenantId",
      "opportunityId",
    ])
    .index("by_tenantId_and_opportunityId_and_submittedAt", [
      "tenantId",
      "opportunityId",
      "submittedAt",
    ])
    .index("by_tenantId_and_leadId_and_submittedAt", [
      "tenantId",
      "leadId",
      "submittedAt",
    ]),

  operationsQualificationRows: defineTable({
    tenantId: v.id("tenants"),
    qualificationEventId: v.id("slackQualificationEvents"),
    opportunityId: v.optional(v.id("opportunities")),
    leadId: v.optional(v.id("leads")),
    slackUserId: v.string(),
    slackTeamId: v.string(),
    resultKind: slackQualificationResultKindValidator,
    // The deal's stage and outcome (docs/plans/phase-5-deal-status.md §3.2);
    // unset with no deal.
    dealStage: v.optional(dealStageValidator),
    dealOutcome: v.optional(dealOutcomeValidator),
    bookingProgramId: v.optional(v.id("tenantPrograms")),
    bookingProgramName: v.optional(v.string()),
    bookingProgramMappingStatus: v.optional(bookedProgramStatusValidator),
    soldProgramId: v.optional(v.id("tenantPrograms")),
    soldProgramName: v.optional(v.string()),
    qualifiedAt: v.number(),
    firstBookedAt: v.optional(v.number()),
    firstMeetingId: v.optional(v.id("meetings")),
    firstMeetingAt: v.optional(v.number()),
    assignedCloserId: v.optional(v.id("users")),
    searchText: v.string(),
    updatedAt: v.number(),
  })
    .index("by_qualificationEventId", ["qualificationEventId"])
    .index("by_tenantId_and_qualifiedAt", ["tenantId", "qualifiedAt"])
    .index("by_tenantId_and_dealStage_and_dealOutcome_and_qualifiedAt", [
      "tenantId",
      "dealStage",
      "dealOutcome",
      "qualifiedAt",
    ])
    .index("by_tenantId_and_bookingProgramId_and_qualifiedAt", [
      "tenantId",
      "bookingProgramId",
      "qualifiedAt",
    ])
    .index("by_tenantId_and_soldProgramId_and_qualifiedAt", [
      "tenantId",
      "soldProgramId",
      "qualifiedAt",
    ])
    .index("by_tenantId_and_slackUserId_and_qualifiedAt", [
      "tenantId",
      "slackUserId",
      "qualifiedAt",
    ])
    .index("by_tenantId_and_firstMeetingAt", ["tenantId", "firstMeetingAt"])
    .index("by_tenantId_and_bookingProgramId_and_firstMeetingAt", [
      "tenantId",
      "bookingProgramId",
      "firstMeetingAt",
    ])
    .index("by_tenantId_and_soldProgramId_and_firstMeetingAt", [
      "tenantId",
      "soldProgramId",
      "firstMeetingAt",
    ])
    .index("by_tenantId_and_slackUserId_and_firstMeetingAt", [
      "tenantId",
      "slackUserId",
      "firstMeetingAt",
    ])
    .index("by_tenantId_and_assignedCloserId_and_firstMeetingAt", [
      "tenantId",
      "assignedCloserId",
      "firstMeetingAt",
    ])
    .searchIndex("search_qualification_rows", {
      searchField: "searchText",
      filterFields: [
        "tenantId",
        "dealStage",
        "dealOutcome",
        "bookingProgramId",
        "soldProgramId",
        "slackUserId",
      ],
    }),

  meetings: defineTable({
    tenantId: v.id("tenants"),
    opportunityId: v.id("opportunities"),
    assignedCloserId: v.id("users"),
    // Existing rows are Calendly. A Calvana booking keeps its id across moves.
    calendlyEventUri: v.optional(v.string()),
    calendlyInviteeUri: v.optional(v.string()),
    bookingProvider: v.optional(provider),
    isExtended: v.optional(v.boolean()),
    calvanaBookingId: v.optional(v.string()),
    calvanaProspectId: v.optional(v.string()),
    calvanaSubmissionId: v.optional(v.string()),
    calvanaCancellationLoss: v.optional(v.boolean()),
    calvanaHostId: v.optional(v.string()),
    calvanaCalendarId: v.optional(v.string()),
    calvanaFormId: v.optional(v.string()),
    calvanaTimeZone: v.optional(v.string()),
    calvanaConfirmed: v.optional(v.boolean()),
    calvanaFree: v.optional(v.boolean()),
    calvanaEvidence: v.optional(v.object({
      outcome: v.optional(v.string()),
      outcomeRecordedAt: v.optional(v.number()),
      outcomeRecordedBy: v.optional(v.string()),
      attendance: v.optional(v.string()),
      updatedAt: v.number(),
    })),
    zoomJoinUrl: v.optional(v.string()), // Legacy Zoom-only field. Keep during migration window.
    meetingJoinUrl: v.optional(v.string()), // Generic online join URL from Calendly location payloads.
    meetingLocationType: v.optional(v.string()), // Raw/normalized Calendly location.type. String to avoid schema churn for new provider types.
    scheduledAt: v.number(),
    durationMinutes: v.number(),
    status: v.union(
      v.literal("scheduled"),
      v.literal("held"),
      v.literal("canceled"),
      v.literal("no_show"),
    ),
    // === v0.6: Call Classification ===
    // "follow_up" when a held meeting on the same deal is scheduled before
    // this one, else "new": a first call until one is held, so a moved first
    // call and a rebook after a no-show are first calls (convex/lib/callType.ts).
    // Set at booking and re-checked when a result is recorded
    // (convex/lib/dealCallTypes.ts); unset on rows the backfill hasn't reached.
    callClassification: v.optional(
      v.union(
        v.literal("new"),
        v.literal("follow_up"),
      ),
    ),
    // === End v0.6: Call Classification ===
    // DEPRECATED (as of meeting-comments feature):
    // All frontend reads/writes removed. Calendly's meeting_notes_plain webhook
    // still populates this field for newly-created meetings. Phase 4 migrates
    // existing data to the meetingComments table. Schedule full removal via the
    // `convex-migration-helper` skill once the Calendly webhook is rerouted to
    // create a system comment instead.
    notes: v.optional(v.string()),
    leadName: v.optional(v.string()), // Denormalized from lead for query efficiency
    createdAt: v.number(),
    heldMarkedAt: v.optional(v.number()),
    canceledAt: v.optional(v.number()),
    // UTM attribution data extracted from Calendly's tracking object.
    // Populated from the invitee.created webhook payload.
    // Undefined for meetings created before UTM tracking was enabled.
    utmParams: v.optional(utmParamsValidator),
    bookingProgramId: v.optional(v.id("tenantPrograms")),
    bookingProgramName: v.optional(v.string()),
    bookingProgramMappingStatus: v.optional(bookedProgramStatusValidator),
    // Staff can identify the program discussed on a Direct call without
    // changing acquisition history or recording a sale.
    callProgram: v.optional(v.object({
      id: v.id("tenantPrograms"),
      name: v.string(),
      userId: v.id("users"),
      selectedAt: v.number(),
    })),
    soldProgramId: v.optional(v.id("tenantPrograms")),
    soldProgramName: v.optional(v.string()),
    // The booking's own record of whether its UTMs matched the registry. Its
    // team and DM closer credit is the booking's dealAttributions rows
    // (docs/plans/phase-3-attribution.md §3.3).
    attributionResolution: v.optional(attributionResolutionValidator),
    attributionResolvedAt: v.optional(v.number()),
    attributionResolutionVersion: v.optional(v.number()),
    utmTruncated: v.optional(v.boolean()),

    // Optional Fathom recording link retained as a passive meeting artifact.
    fathomLink: v.optional(v.string()),
    fathomLinkSavedAt: v.optional(v.number()),

    // === Feature H: Closer Unavailability & Redistribution ===
    // Denormalized source closer for the most recent reassignment.
    // Undefined means the meeting has never been reassigned.
    reassignedFromCloserId: v.optional(v.id("users")),
    // === End Feature H ===

    // === Feature B: No-Show Tracking ===
    // When the no-show was recorded (by closer or webhook handler).
    noShowMarkedAt: v.optional(v.number()),
    noShowKeptOpen: v.optional(v.boolean()),
    // Structured reason for the no-show.
    noShowReason: v.optional(
      v.union(
        v.literal("no_response"),
        v.literal("late_cancel"),
        v.literal("technical_issues"),
        v.literal("other"),
      ),
    ),
    // Free-text note from the closer explaining the no-show.
    noShowNote: v.optional(v.string()),
    // Who created the no-show record.
    noShowMarkedByUserId: v.optional(v.id("users")),
    noShowSource: v.optional(
      v.union(
        v.literal("closer"),
        v.literal("admin_manual"),
        v.literal("calendly_webhook"),
      ),
    ),
    // === End Feature B: No-Show Tracking ===

    // === Feature B: Reschedule Chain ===
    // The meeting this one replaces: a slot given up in a Calendly reschedule
    // (canceled, so "moved") or a call missed before a no-show rebook.
    rescheduledFromMeetingId: v.optional(v.id("meetings")),
    // === End Feature B: Reschedule Chain ===
    operationsStatsSyncedAt: v.optional(v.number()),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: booking and detail views take the newest meetings first
    .index("by_opportunityId", ["opportunityId"])
    .index("by_tenantId_and_scheduledAt", ["tenantId", "scheduledAt"])
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"])
    // A replaced meeting's successor: whether a canceled slot was moved.
    .index("by_rescheduledFromMeetingId", ["rescheduledFromMeetingId"])
    .index("by_tenantId_and_calendlyInviteeUri", ["tenantId", "calendlyInviteeUri"])
    .index("by_tenantId_and_calvanaSubmissionId", ["tenantId", "calvanaSubmissionId"])
    .index("by_tenantId_and_calvanaBookingId", ["tenantId", "calvanaBookingId"])
    .index("by_tenantId_and_calvanaProspectId_and_createdAt", ["tenantId", "calvanaProspectId", "createdAt"])
    .index("by_tenant_calvanaProspect_calendar_rescheduledFrom_createdAt", [
      "tenantId", "calvanaProspectId", "calvanaCalendarId", "rescheduledFromMeetingId", "createdAt",
    ])
    .index("by_tenantId_and_calendlyEventUri", ["tenantId", "calendlyEventUri"])
    .index("by_tenantId_and_status_and_scheduledAt", [
      "tenantId",
      "status",
      "scheduledAt",
    ])
    .index("by_opportunityId_and_status_and_bookingProvider", ["opportunityId", "status", "bookingProvider"])
    .index("by_opportunityId_and_status_and_scheduledAt", ["opportunityId", "status", "scheduledAt"])
    .index("by_opportunityId_and_scheduledAt", [
      "opportunityId",
      "scheduledAt",
    ])
    .index("by_tenantId_and_assignedCloserId_and_scheduledAt", [
      "tenantId",
      "assignedCloserId",
      "scheduledAt",
    ])
    .index("by_tenantId_and_assignedCloserId_and_status_and_scheduledAt", [
      "tenantId",
      "assignedCloserId",
      "status",
      "scheduledAt",
    ])
    .index("by_tenantId_and_bookingProgramId_and_scheduledAt", [
      "tenantId",
      "bookingProgramId",
      "scheduledAt",
    ])
    .index("by_tenantId_and_soldProgramId_and_scheduledAt", [
      "tenantId",
      "soldProgramId",
      "scheduledAt",
    ]),

  // Replaces the single-textarea meeting notes flow with a multi-user comment log.
  // Soft-delete keeps the audit trail intact while hiding removed comments.
  meetingComments: defineTable({
    tenantId: v.id("tenants"),
    meetingId: v.id("meetings"),
    authorId: v.id("users"),
    content: v.string(),
    createdAt: v.number(),
    editedAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
  })
    .index("by_meetingId_and_createdAt", ["meetingId", "createdAt"])
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"]),

  // === Feature H: Closer Unavailability & Redistribution ===
  closerUnavailability: defineTable({
    tenantId: v.id("tenants"),
    closerId: v.id("users"),
    date: v.number(), // Start-of-day UTC timestamp for the target date
    startTime: v.optional(v.number()),
    endTime: v.optional(v.number()),
    isFullDay: v.boolean(),
    reason: v.union(
      v.literal("sick"),
      v.literal("emergency"),
      v.literal("personal"),
      v.literal("other"),
    ),
    note: v.optional(v.string()),
    createdByUserId: v.id("users"),
    createdAt: v.number(),
  })
    .index("by_tenantId_and_date", ["tenantId", "date"])
    .index("by_closerId_and_date", ["closerId", "date"]),

  meetingReassignments: defineTable({
    tenantId: v.id("tenants"),
    meetingId: v.id("meetings"),
    opportunityId: v.id("opportunities"),
    fromCloserId: v.id("users"),
    toCloserId: v.id("users"),
    reason: v.string(),
    unavailabilityId: v.optional(v.id("closerUnavailability")),
    reassignedByUserId: v.id("users"),
    reassignedAt: v.number(),
  })
    .index("by_meetingId", ["meetingId"])
    .index("by_unavailabilityId", ["unavailabilityId"])
    .index("by_tenantId_and_reassignedAt", ["tenantId", "reassignedAt"]),
  // === End Feature H ===

  eventTypeConfigs: defineTable({
    tenantId: v.id("tenants"),
    calendlyEventTypeUri: v.string(),
    displayName: v.string(),
    paymentLinks: v.optional(
      v.array(
        v.object({
          provider: v.string(),
          label: v.string(),
          url: v.string(),
        }),
      ),
    ),
    createdAt: v.number(),

    // === Feature F: Event Type Field Mappings ===
    // CRM-only overlays (not from Calendly).
    // Tells the pipeline which Calendly form question maps to which identity field.
    customFieldMappings: v.optional(
      v.object({
        socialHandleField: v.optional(v.string()),
        socialHandleType: v.optional(
          v.union(
            v.literal("instagram"),
            v.literal("tiktok"),
            v.literal("twitter"),
            v.literal("other_social"),
          ),
        ),
        phoneField: v.optional(v.string()),
      }),
    ),
    // Auto-discovered from incoming bookings (system-managed, read-only from admin perspective).
    // Populates the dropdown options in the field mapping configuration dialog.
    knownCustomFieldKeys: v.optional(v.array(v.string())),
    // === End Feature F ===
    bookingProgramId: v.optional(v.id("tenantPrograms")),
    bookingProgramName: v.optional(v.string()),
    bookingProgramMappingStatus: v.optional(bookingProgramMappingStatusValidator),
    bookingBaseUrl: v.optional(v.string()),
    bookingUrlSource: v.optional(
      v.union(
        v.literal("admin_entered"),
        v.literal("imported_sheet"),
        v.literal("calendly_synced"),
      ),
    ),
    // Legacy portal visibility. A tenant on booking coverage publishes an
    // event type by putting it in a cell instead.
    linkPortalEnabled: v.optional(v.boolean()),
    // Sorted out of booking setup as not a sales call. Always unmapped.
    notSalesCallAt: v.optional(v.number()),
    // Extended event types allow booking further in advance (e.g. 2-3 days out).
    isExtended: v.optional(v.boolean()),
    // A closer's personal calendar used for closer links: a booking without a
    // fixed program takes its program from the link's `utm_content` code.
    // Set by Booking > Closer links; kept when the closer moves to another
    // calendar so links already sent still resolve.
    programFromLinkAt: v.optional(v.number()),

    // Calendly-owned metadata from GET /event_types. All fields remain
    // optional for widen-only rollout safety.
    calendlyName: v.optional(v.string()),
    displayNameSource: v.optional(
      v.union(
        v.literal("admin_entered"),
        v.literal("calendly_synced"),
        v.literal("webhook_discovered"),
      ),
    ),
    calendlySchedulingUrl: v.optional(v.string()),
    calendlySlug: v.optional(v.string()),
    calendlyActive: v.optional(v.boolean()),
    calendlyDeletedAt: v.optional(v.string()),
    calendlyCreatedAt: v.optional(v.string()),
    calendlyUpdatedAt: v.optional(v.string()),
    calendlyDurationMinutes: v.optional(v.number()),
    calendlyKind: v.optional(v.string()),
    calendlyType: v.optional(v.string()),
    calendlyBookingMethod: v.optional(v.string()),
    calendlyPoolingType: v.optional(v.string()),
    calendlySecret: v.optional(v.boolean()),
    calendlyAdminManaged: v.optional(v.boolean()),
    calendlyColor: v.optional(v.string()),
    calendlyLocale: v.optional(v.string()),
    calendlyOwnerUri: v.optional(v.string()),
    // The Calendly user URI of a round robin's only host, as the event type
    // sync last verified it. Closer links treat such a round robin as that
    // person's own calendar. Written only by the sync's host check.
    calendlySoleHostUri: v.optional(v.string()),
    calendlyProfileName: v.optional(v.string()),
    calendlySyncStatus: v.optional(
      v.union(
        v.literal("active"),
        v.literal("inactive"),
        v.literal("deleted"),
        v.literal("not_returned"),
      ),
    ),
    lastCalendlySeenAt: v.optional(v.number()),
    lastCalendlySyncedAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  })
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: event type lists show configs in creation order
    .index("by_tenantId", ["tenantId"])
    .index(
      "by_tenantId_and_calendlyEventTypeUri",
      ["tenantId", "calendlyEventTypeUri"],
    )
    .index("by_tenantId_and_calendlyOwnerUri", ["tenantId", "calendlyOwnerUri"])
    .index("by_tenantId_and_calendlySoleHostUri", ["tenantId", "calendlySoleHostUri"]),

  tenantPrograms: defineTable({
    tenantId: v.id("tenants"),
    name: v.string(),
    normalizedName: v.string(),
    description: v.optional(v.string()),
    defaultCurrency: v.optional(v.string()),
    // The program's code in closer links (`utm_content`). Unique in the
    // tenant across current and retired codes, so a sent link never resolves
    // to another program. Unset until allocated.
    linkCode: v.optional(v.string()),
    // Codes this program used before an admin edited them. Never reissued.
    retiredLinkCodes: v.optional(v.array(v.string())),
    archivedAt: v.optional(v.number()),
    createdAt: v.number(),
    createdByUserId: v.id("users"),
    updatedAt: v.number(),
  })
    .index("by_tenantId_and_archivedAt", ["tenantId", "archivedAt"])
    .index("by_tenantId_and_normalizedName", [
      "tenantId",
      "normalizedName",
    ])
    .index("by_tenantId_and_linkCode", ["tenantId", "linkCode"]),

  // One per person and program bought (docs/plans/phase-4-customers.md §3.1).
  // Derived from payments by syncPersonEnrollments; it holds no copy of the
  // person, the program or the payments.
  enrollments: defineTable({
    tenantId: v.id("tenants"),
    leadId: v.id("leads"),
    programId: v.id("tenantPrograms"),
    // From the earliest payment for this program, on any of the person's
    // deals, that isn't disputed (§4.1). Re-derived when payments change.
    opportunityId: v.id("opportunities"),
    enrolledAt: v.number(), // that payment's recordedAt
    status: enrollmentStatusValidator,
    // Set when an admin changes the status; unset while it was never changed.
    statusChangedAt: v.optional(v.number()),
    statusChangedByUserId: v.optional(v.id("users")),
    createdAt: v.number(),
  })
    .index("by_tenantId_and_leadId_and_programId", [
      "tenantId",
      "leadId",
      "programId",
    ])
    .index("by_tenantId_and_enrolledAt", ["tenantId", "enrolledAt"]),

  paymentRecords: defineTable({
    tenantId: v.id("tenants"),
    opportunityId: v.optional(v.id("opportunities")),
    meetingId: v.optional(v.id("meetings")),
    attributedCloserId: v.optional(v.id("users")),
    amountMinor: v.number(),
    currency: v.string(),
    recordedByUserId: v.id("users"),
    programId: v.id("tenantPrograms"),
    programName: v.string(),
    paymentType: paymentTypeValidator,
    referenceCode: v.optional(v.string()),
    proofFileId: v.optional(v.id("_storage")),
    // Optional Fathom call-recording link captured as evidence for a payment.
    // Unlike `meetings.fathomLink`, this lives on the payment itself so
    // additional payments on a won opportunity (which may have no new meeting)
    // can still carry a recording link. Stored as a validated http/https URL.
    fathomLink: v.optional(v.string()),
    // Optional free-form note captured by the admin at the time of logging.
    // Used for audit context on additional payments
    // (e.g. "re-enrollment after 6-month gap", "partial chargeback resolved").
    note: v.optional(v.string()),
    status: v.union(
      v.literal("recorded"),
      v.literal("verified"),
      v.literal("disputed"),
    ),
    verifiedAt: v.optional(v.number()),
    verifiedByUserId: v.optional(v.id("users")),
    statusChangedAt: v.optional(v.number()),
    // `recordedAt` is the effective "paid at" timestamp used by all reporting
    // queries.
    recordedAt: v.number(),
    origin: paymentOriginValidator,
    // How the payment was entered (closer-assistant.md §6.3). Set on every
    // new payment; unset on rows written before the AI assistant.
    recordedVia: v.optional(v.union(v.literal("web"), v.literal("mcp"))),
    // clientInfo.name of the MCP client, for payments an agent logged.
    agentClient: v.optional(v.string()),
    // SHA-256 of the proof file, read from _storage when the payment is
    // written. Another payment in the tenant with the same hash sets
    // proofReused, which Billing shows to the reviewer.
    proofSha256: v.optional(v.string()),
    proofReused: v.optional(v.boolean()),
  })
    .index("by_tenantId_and_proofSha256", ["tenantId", "proofSha256"])
    .index("by_opportunityId_and_recordedAt", [
      "opportunityId",
      "recordedAt",
    ])
    .index("by_opportunityId_and_status_and_recordedAt", ["opportunityId", "status", "recordedAt"])
    .index("by_tenantId_and_recordedAt", ["tenantId", "recordedAt"])
    .index("by_tenantId_and_status_and_recordedAt", [
      "tenantId",
      "status",
      "recordedAt",
    ])
    .index("by_tenantId_and_attributedCloserId_and_recordedAt", [
      "tenantId",
      "attributedCloserId",
      "recordedAt",
    ])
    .index("by_tenantId_and_origin_and_recordedAt", [
      "tenantId",
      "origin",
      "recordedAt",
    ])
    .index("by_tenantId_and_programId_and_recordedAt", [
      "tenantId",
      "programId",
      "recordedAt",
    ])
    .index("by_tenantId_and_status_and_programId_and_recordedAt", [
      "tenantId",
      "status",
      "programId",
      "recordedAt",
    ])
    .index("by_tenantId_and_status_and_paymentType_and_recordedAt", [
      "tenantId",
      "status",
      "paymentType",
      "recordedAt",
    ])
    .index("by_tenantId_status_programId_paymentType_recordedAt", [
      "tenantId",
      "status",
      "programId",
      "paymentType",
      "recordedAt",
    ]),

  billingExportEvents: defineTable({
    tenantId: v.id("tenants"),
    actorUserId: v.id("users"),
    filtersJson: v.string(),
    exactCount: v.number(),
    exportedCount: v.number(),
    truncated: v.boolean(),
    createdAt: v.number(),
  })
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"]),

  billingOpsReadinessChecks: defineTable({
    tenantId: v.id("tenants"),
    actorSubject: v.string(),
    status: v.union(v.literal("passed"), v.literal("failed")),
    checkedAt: v.number(),
    aggregateBackfilledAt: v.optional(v.number()),
    filtersJson: v.string(),
    summaryJson: v.string(),
  })
    .index("by_tenantId_and_checkedAt", ["tenantId", "checkedAt"])
    .index("by_tenantId_and_status_and_checkedAt", [
      "tenantId",
      "status",
      "checkedAt",
    ]),

  followUps: defineTable({
    tenantId: v.id("tenants"),
    opportunityId: v.id("opportunities"),
    leadId: v.id("leads"),
    closerId: v.id("users"),
    type: v.union(
      v.literal("scheduling_link"),
      v.literal("manual_reminder"),
    ),
    schedulingLinkUrl: v.optional(v.string()),
    bookingProviderVersion: v.optional(v.number()),
    calvanaFormId: v.optional(v.string()),
    calvanaBookingId: v.optional(v.string()),
    calendlyEventUri: v.optional(v.string()),
    // The call the follow-up was set from (the meeting's outcome, or the
    // no-show a reschedule link follows). Absent on rows written before
    // 2026-10-29 and on follow-ups set without a meeting; readers fall back
    // to `loadFollowedMeeting` (lib/followedMeeting.ts).
    sourceMeetingId: v.optional(v.id("meetings")),
    contactMethod: v.optional(
      v.union(v.literal("call"), v.literal("text")),
    ),
    reminderScheduledAt: v.optional(v.number()),
    reminderNote: v.optional(v.string()),
    completedAt: v.optional(v.number()),
    completionNote: v.optional(v.string()),
    // Structured completion tag for reminder-driven outcomes.
    // Legacy follow-ups remain valid without backfill during the rollout.
    completionOutcome: v.optional(
      v.union(
        v.literal("payment_received"),
        v.literal("lost"),
        v.literal("no_response_rescheduled"),
        v.literal("no_response_given_up"),
        v.literal("no_response_close_only"),
      ),
    ),
    reason: v.union(
      v.literal("closer_initiated"),
      v.literal("cancellation_follow_up"),
      v.literal("no_show_follow_up"),
      v.literal("admin_initiated"),
      v.literal("overran_review_resolution"),
      v.literal("stale_opportunity_nudge"),
    ),
    status: v.union(
      v.literal("pending"),
      v.literal("booked"),
      v.literal("completed"),
      v.literal("expired"),
    ),
    bookedAt: v.optional(v.number()),
    createdAt: v.number(),
    createdByUserId: v.optional(v.id("users")),
    createdSource: v.optional(
      v.union(
        v.literal("closer"),
        v.literal("admin"),
        v.literal("system"),
      ),
    ),
  })
    .index(
      "by_tenantId_and_closerId_and_status",
      ["tenantId", "closerId", "status"],
    )
    .index("by_tenantId_and_leadId_and_createdAt", [
      "tenantId",
      "leadId",
      "createdAt",
    ])
    .index("by_tenantId_and_closerId_and_type_and_status_reminderScheduledAt", [
      "tenantId",
      "closerId",
      "type",
      "status",
      "reminderScheduledAt",
    ])
    .index("by_tenantId_and_status_and_createdAt", [
      "tenantId",
      "status",
      "createdAt",
    ])
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"])
    .index("by_opportunityId_and_status_and_reason", [
      "opportunityId",
      "status",
      "reason",
    ]),

  // === v0.5b: Domain Events (Finding 1) ===
  domainEvents: defineTable({
    tenantId: v.id("tenants"),
    entityType: v.union(
      v.literal("opportunity"),
      v.literal("meeting"),
      v.literal("lead"),
      // The old customer.* events; nothing emits it since Phase 4.
      v.literal("customer"),
      v.literal("enrollment"),
      v.literal("followUp"),
      v.literal("user"),
      v.literal("payment"),
      v.literal("slackInstallation"),
    ),
    entityId: v.string(),
    eventType: v.string(),
    occurredAt: v.number(),
    actorUserId: v.optional(v.id("users")),
    source: v.union(
      v.literal("closer"),
      v.literal("admin"),
      v.literal("pipeline"),
      v.literal("system"),
    ),
    fromStatus: v.optional(v.string()),
    toStatus: v.optional(v.string()),
    reason: v.optional(v.string()),
    metadata: v.optional(v.string()),
    // The person the event is about and the team member who acted, so the
    // log can serve as the person timeline (docs/plans/phase-1-foundations.md
    // §6.2). Unset on older events until the link backfill reaches them.
    leadId: v.optional(v.id("leads")),
    teamMemberId: v.optional(v.id("teamMembers")),
  })
    .index("by_tenantId_and_occurredAt", ["tenantId", "occurredAt"])
    .index("by_tenantId_and_entityType_and_entityId_and_eventType", [
      "tenantId", "entityType", "entityId", "eventType",
    ])
    .index("by_tenantId_and_entityType_and_entityId_and_occurredAt", [
      "tenantId",
      "entityType",
      "entityId",
      "occurredAt",
    ])
    .index("by_tenantId_and_eventType_and_occurredAt", [
      "tenantId",
      "eventType",
      "occurredAt",
    ])
    .index("by_tenantId_and_actorUserId_and_occurredAt", [
      "tenantId",
      "actorUserId",
      "occurredAt",
    ])
    // Closer actions without the pipeline's touches
    // (docs/plans/phase-2-person-first.md §8).
    .index("by_tenantId_and_source_and_occurredAt", [
      "tenantId",
      "source",
      "occurredAt",
    ])
    .index("by_tenantId_and_leadId_and_occurredAt", [
      "tenantId",
      "leadId",
      "occurredAt",
    ])
    .index("by_tenantId_and_teamMemberId_and_occurredAt", [
      "tenantId",
      "teamMemberId",
      "occurredAt",
    ]),
  // === End v0.5b: Domain Events ===

  // === v0.5b: Meeting Form Responses (Finding 2) ===
  meetingFormResponses: defineTable({
    tenantId: v.id("tenants"),
    meetingId: v.id("meetings"),
    opportunityId: v.id("opportunities"),
    leadId: v.id("leads"),
    eventTypeConfigId: v.optional(v.id("eventTypeConfigs")),
    fieldCatalogId: v.optional(v.id("eventTypeFieldCatalog")),
    fieldKey: v.string(),
    questionLabelSnapshot: v.string(),
    answerText: v.string(),
    capturedAt: v.number(),
  })
    .index("by_meetingId", ["meetingId"])
    .index("by_tenantId_and_eventTypeConfigId", [
      "tenantId",
      "eventTypeConfigId",
    ])
    .index("by_tenantId_and_fieldKey", ["tenantId", "fieldKey"])
    .index("by_leadId", ["leadId"]),
  // === End v0.5b: Meeting Form Responses ===

  // === v0.5b: Event Type Field Catalog (Finding 2) ===
  eventTypeFieldCatalog: defineTable({
    tenantId: v.id("tenants"),
    eventTypeConfigId: v.id("eventTypeConfigs"),
    fieldKey: v.string(),
    currentLabel: v.string(),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(),
    valueType: v.optional(v.string()),
  })
    .index("by_tenantId_and_eventTypeConfigId", [
      "tenantId",
      "eventTypeConfigId",
    ])
    .index("by_tenantId_and_fieldKey", ["tenantId", "fieldKey"]),
  // === End v0.5b: Event Type Field Catalog ===

  // === v0.5b: Tenant Calendly Connections (Finding 14) ===
  tenantCalendlyConnections: defineTable({
    tenantId: v.id("tenants"),
    calendlyAccessToken: v.optional(v.string()),
    calendlyRefreshToken: v.optional(v.string()),
    calendlyTokenExpiresAt: v.optional(v.number()),
    calendlyRefreshLockUntil: v.optional(v.number()),
    lastTokenRefreshAt: v.optional(v.number()),
    codeVerifier: v.optional(v.string()),
    oauthInitiator: v.optional(v.id("users")),
    oauthExpiresAt: v.optional(v.number()),
    calendlyOrganizationUri: v.optional(v.string()),
    calendlyUserUri: v.optional(v.string()),
    calendlyWebhookUri: v.optional(v.string()),
    calendlyWebhookSigningKey: v.optional(v.string()),
    connectionStatus: v.optional(
      v.union(
        v.literal("connected"),
        v.literal("disconnected"),
        v.literal("token_expired"),
      ),
    ),
    lastHealthCheckAt: v.optional(v.number()),
    lastWebhookVerifiedAt: v.optional(v.number()),
    deliveryGapAt: v.optional(v.number()),
    webhookProvisioningStartedAt: v.optional(v.number()),

    eventTypeSyncLockUntil: v.optional(v.number()),
    lastEventTypeSyncStartedAt: v.optional(v.number()),
    lastEventTypeSyncCompletedAt: v.optional(v.number()),
    lastEventTypeSyncStatus: v.optional(
      v.union(
        v.literal("success"),
        v.literal("failed"),
        v.literal("skipped"),
      ),
    ),
    lastEventTypeSyncError: v.optional(v.string()),
    lastEventTypeSyncCount: v.optional(v.number()),
    lastEventTypeSyncSummary: v.optional(
      v.object({
        totalSeen: v.number(),
        created: v.number(),
        updated: v.number(),
        unchanged: v.number(),
        inactive: v.number(),
        deleted: v.number(),
        notReturned: v.number(),
        questionsMerged: v.number(),
      }),
    ),
  }).index("by_tenantId", ["tenantId"]),
  // === End v0.5b: Tenant Calendly Connections ===

  // === Slack Bot v1: OAuth Install & Token Rotation ===
  slackInstallations: defineTable({
    tenantId: v.id("tenants"),

    // Slack workspace identity. Inbound payloads must join on teamId + appId,
    // not teamId alone, because dev/prod Slack apps can share a workspace.
    teamId: v.string(),
    teamName: v.string(),
    enterpriseId: v.optional(v.string()),
    isEnterpriseInstall: v.boolean(),
    appId: v.string(),

    botUserId: v.string(),
    botAccessToken: v.string(),
    scopes: v.array(v.string()),

    // Phase 5 configures these; until then the install can still be active.
    notifyChannelId: v.optional(v.string()),
    notifyChannelName: v.optional(v.string()),
    staleReminderChannelId: v.optional(v.string()),
    staleReminderChannelName: v.optional(v.string()),
    notifyChannelError: v.optional(
      v.object({
        code: v.string(),
        channelId: v.string(),
        channelName: v.optional(v.string()),
        occurredAt: v.number(),
      }),
    ),
    staleReminderChannelError: v.optional(
      v.object({
        code: v.string(),
        channelId: v.string(),
        channelName: v.optional(v.string()),
        occurredAt: v.number(),
      }),
    ),
    // Opt-in: lead gen submissions post here only when a channel is set.
    leadGenNotifyChannelId: v.optional(v.string()),
    leadGenNotifyChannelName: v.optional(v.string()),
    leadGenNotifyChannelError: v.optional(
      v.object({
        code: v.string(),
        channelId: v.string(),
        channelName: v.optional(v.string()),
        occurredAt: v.number(),
      }),
    ),
    // Booking review alerts post here, or to notifyChannelId when unset.
    bookingReviewChannelId: v.optional(v.string()),
    bookingReviewChannelName: v.optional(v.string()),
    bookingReviewChannelError: v.optional(
      v.object({
        code: v.string(),
        channelId: v.string(),
        channelName: v.optional(v.string()),
        occurredAt: v.number(),
      }),
    ),
    // Opt-in: closers' end-of-day reports post here. No fallback channel.
    eodReportChannelId: v.optional(v.string()),
    eodReportChannelName: v.optional(v.string()),
    eodReportChannelError: v.optional(
      v.object({
        code: v.string(),
        channelId: v.string(),
        channelName: v.optional(v.string()),
        occurredAt: v.number(),
      }),
    ),

    installedByWorkosUserId: v.string(),
    installedAt: v.number(),

    tokenExpiresAt: v.number(),
    refreshToken: v.string(),
    lastRefreshedAt: v.optional(v.number()),
    refreshLockHolder: v.optional(v.string()),
    refreshLockAcquiredAt: v.optional(v.number()),

    status: v.union(
      v.literal("active"),
      v.literal("token_expired"),
      v.literal("revoked"),
      v.literal("uninstalled"),
    ),
    uninstalledAt: v.optional(v.number()),
  })
    .index("by_tenantId", ["tenantId"])
    .index("by_teamId_and_appId", ["teamId", "appId"])
    .index("by_status_and_tokenExpiresAt", ["status", "tokenExpiresAt"]),

  slackOAuthStates: defineTable({
    tenantId: v.id("tenants"),
    workosUserId: v.string(),
    stateHash: v.string(),
    nonceHash: v.string(),
    issuedAt: v.number(),
    expiresAt: v.number(),
    consumedAt: v.optional(v.number()),
  })
    .index("by_stateHash", ["stateHash"])
    .index("by_expiresAt", ["expiresAt"]),

  /**
   * Per-tenant Slack-user directory. Opportunities store only immutable Slack
   * IDs; this table carries the mutable display snapshot.
   */
  slackUsers: defineTable({
    tenantId: v.id("tenants"),
    installationId: v.id("slackInstallations"),
    slackUserId: v.string(),
    slackTeamId: v.string(),
    username: v.optional(v.string()),
    realName: v.optional(v.string()),
    displayName: v.optional(v.string()),
    avatarUrl: v.optional(v.string()),
    timezone: v.optional(v.string()),
    isBot: v.boolean(),
    isDeleted: v.boolean(),
    crmUserId: v.optional(v.id("users")),
    // Deprecated compatibility for an earlier per-setter goal draft.
    // Do not read or write this field; team goal lives on tenants.
    dailyQualificationQuota: v.optional(v.number()),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(),
    lastSyncedAt: v.number(),
    // The linked CRM user's team member when `crmUserId` is set, else its own.
    teamMemberId: v.optional(v.id("teamMembers")),
  })
    .index("by_tenantId_and_slackUserId", ["tenantId", "slackUserId"])
    .index("by_installationId_and_slackUserId", [
      "installationId",
      "slackUserId",
    ])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- needs _creationTime order: qualifier lists show users in creation order
    .index("by_tenantId", ["tenantId"])
    .index("by_tenantId_and_teamMemberId", ["tenantId", "teamMemberId"]),

  /**
   * Redacted audit trail of inbound Slack payloads. Raw bodies are used only
   * in memory for HMAC verification and hashing.
   */
  rawSlackEvents: defineTable({
    tenantId: v.optional(v.id("tenants")),
    teamId: v.string(),
    apiAppId: v.optional(v.string()),
    eventType: v.string(),
    payloadRedacted: v.string(),
    requestHash: v.string(),
    slackEventId: v.optional(v.string()),
    receivedAt: v.number(),
    expiresAt: v.number(),
    processed: v.boolean(),
    processingError: v.optional(v.string()),
  })
    .index("by_requestHash", ["requestHash"])
    .index("by_expiresAt", ["expiresAt"]),
  // === End Slack Bot v1 ===

  // === Public Support Requests ===
  supportTickets: defineTable({
    name: v.string(),
    email: v.string(),
    organizationName: v.optional(v.string()),
    slackWorkspace: v.optional(v.string()),
    subject: v.string(),
    message: v.string(),
    source: v.literal("support_page"),
    status: v.union(
      v.literal("new"),
      v.literal("reviewed"),
      v.literal("closed"),
    ),
    createdAt: v.number(),
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_status_and_createdAt", ["status", "createdAt"]),
  // === End Public Support Requests ===

  // Every call type the call-type backfill changed, written before the change
  // (convex/reporting/callTypeBackfill.ts). The old types can't be recomputed,
  // so this is what makes the reverse exact. Written only by the backfill and
  // its reverse; dropped once the reports overhaul has run for two weeks.
  callTypeBackfillChanges: defineTable({
    tenantId: v.id("tenants"),
    meetingId: v.id("meetings"),
    from: v.union(v.literal("new"), v.literal("follow_up"), v.literal("unset")),
    to: v.union(v.literal("new"), v.literal("follow_up")),
    changedAt: v.number(),
    revertedAt: v.optional(v.number()),
    revertSkipped: v.optional(v.union(v.literal("meeting_deleted"), v.literal("changed_since"))),
  }).index("by_meetingId", ["meetingId"]),
});
