import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";

export const provider = v.union(v.literal("calendly"), v.literal("calvana"));
export type BookingProvider = Infer<typeof provider>;

// A bounded catalog snapshot, replaced in full. The booking pages and their host
// pools are managed in Calvana. Approval below pins the snapshot they were read from.
export const catalog = v.object({
  members: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      email: v.string(),
      active: v.boolean(),
      takesCalls: v.boolean(),
      pickable: v.boolean(),
    }),
  ),
  calendars: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      active: v.boolean(),
      hosts: v.array(v.string()),
      duration: v.number(),
      health: v.optional(v.string()),
      // A partial provider response or a pre-upgrade snapshot has no policy proof.
      policy: v.optional(v.object({
        assignment: v.string(),
        formId: v.union(v.string(), v.null()),
        bufferBefore: v.number(),
        bufferAfter: v.number(),
        minimumNotice: v.number(),
        windowDays: v.number(),
        // Same order as the sorted host IDs above.
        capacities: v.array(v.number()),
      })),
    }),
  ),
  forms: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      live: v.boolean(),
      url: v.optional(v.string()),
      calendars: v.array(v.string()),
      updatedAt: v.string(),
      questions: v.array(
        v.object({
          id: v.string(),
          text: v.string(),
          type: v.string(),
          required: v.boolean(),
          options: v.array(v.string()),
          contact: v.string(),
        }),
      ),
    }),
  ),
});
export type Catalog = Infer<typeof catalog>;

export const mappings = v.object({
  hosts: v.array(v.object({ memberId: v.string(), userId: v.id("users") })),
  // A missing row means setup is incomplete. Only an explicit null means
  // a single-host Direct call whose program is chosen on the call or sale.
  calendars: v.array(v.object({ calendarId: v.string(), programId: v.union(v.id("tenantPrograms"), v.null()) })),
  forms: v.array(
    v.object({
      formId: v.string(),
      // Team-specific or explicitly shared. A return is never a public portal route.
      teamIds: v.array(v.id("attributionTeams")),
      shared: v.boolean(),
      purpose: v.union(
        v.literal("routing"),
        v.literal("program"),
        v.literal("personal"),
        v.literal("return"),
      ),
      handleQuestion: v.optional(v.string()),
    }),
  ),
  analytics: v.boolean(),
});
export type Mappings = Infer<typeof mappings>;

export const deliveryState = v.union(
  v.literal("pending"),
  v.literal("applied"),
  v.literal("ignored"),
  v.literal("held"),
);

const transferScan = v.object({ generation: v.number(), cursor: v.string(), cutoff: v.number() });

export const calvanaTables = {
  calvanaSetups: defineTable({
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    workspaceId: v.string(),
    name: v.string(),
    timezone: v.string(),
    key: v.string(),
    routeHash: v.string(),
    catalog,
    catalogReadAt: v.optional(v.number()),
    expiresAt: v.number(),
    // Only until endpoint creation is acknowledged. Replay must send the identical callback.
    sealedCallback: v.optional(v.string()),
    attemptedAt: v.optional(v.number()),
    endpointId: v.optional(v.string()),
    secret: v.optional(v.string()),
    keyId: v.optional(v.string()),
    generation: v.number(),
  })
    .index("by_tenantId", ["tenantId"])
    .index("by_workspaceId", ["workspaceId"])
    .index("by_routeHash", ["routeHash"])
    .index("by_expiresAt", ["expiresAt"]),

  calvanaConnections: defineTable({
    tenantId: v.id("tenants"),
    workspaceId: v.string(),
    name: v.string(),
    timezone: v.string(),
    key: v.string(), // sealed with the workspace and tenant as associated data
    keyId: v.optional(v.string()),
    endpointId: v.string(),
    secret: v.string(),
    routeHash: v.string(),
    generation: v.number(),
    connectedAt: v.number(),
    verifiedAt: v.optional(v.number()),
    checkedAt: v.number(),
    lastGoodCatalogAt: v.optional(v.number()),
    rosterAt: v.optional(v.number()),
    rosterPending: v.optional(v.object({
      calendarIds: v.array(v.string()),
      previousCheckedAt: v.number(),
      observedAt: v.number(),
      attempts: v.number(),
      requiresApproval: v.optional(v.literal(true)),
      // Hosts seen leaving a cached calendar, including on partial reads.
      // Omitted for legacy or over-budget observations.
      observedAbsent: v.optional(v.array(v.object({ calendarId: v.string(), hosts: v.array(v.string()) }))),
    })),
    rosterRecheckAt: v.optional(v.number()),
    rosterQuickChecks: v.optional(v.object({ startedAt: v.number(), count: v.number() })),
    catalogInspection: v.optional(v.object({ id: v.string(), expiresAt: v.number() })),
    error: v.optional(v.string()),
    catalog,
    mappings: v.optional(mappings),
    approvedAt: v.optional(v.number()),
    approvedBy: v.optional(v.id("users")),
    syncSince: v.optional(v.number()),
    syncCursor: v.optional(v.string()),
    // Page independently past blocked host changes. A new generation starts at the front.
    heldTransferScan: v.optional(transferScan),
    pendingTransferScan: v.optional(transferScan),
    heldMoveScan: v.optional(transferScan),
    snapshotStartedAt: v.optional(v.number()),
    snapshotSince: v.optional(v.number()),
    snapshotCursor: v.optional(v.string()),
    lastSyncAt: v.optional(v.number()),
    lastScanAt: v.optional(v.number()),
    scanFrom: v.optional(v.number()),
    scanCursor: v.optional(v.string()),
    syncError: v.optional(v.string()),
  })
    .index("by_tenantId", ["tenantId"])
    .index("by_workspaceId", ["workspaceId"])
    .index("by_routeHash", ["routeHash"]),

  // Calendar observations are separate from settings saved by a person.
  // A new approval never erases an earlier interval of uncertain membership.
  calvanaRosterChanges: defineTable({
    tenantId: v.id("tenants"),
    workspaceId: v.string(),
    calendarId: v.string(),
    generation: v.number(),
    setupId: v.id("bookingProviderChanges"),
    setupVersion: v.number(),
    previousCheckedAt: v.number(),
    checkedAt: v.number(),
    acceptedAt: v.number(),
    previousHosts: v.array(v.string()),
    hosts: v.array(v.string()),
    observedAbsent: v.optional(v.array(v.string())),
  })
    .index("by_tenantId_and_workspaceId_and_calendarId_and_acceptedAt", ["tenantId", "workspaceId", "calendarId", "acceptedAt"])
    .index("by_tenantId_and_workspaceId_and_acceptedAt", ["tenantId", "workspaceId", "acceptedAt"]),

  bookingProviderChanges: defineTable({
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    version: v.number(),
    previous: provider,
    selected: provider,
    paused: v.boolean(),
    changedAt: v.number(),
    reason: v.union(v.literal("connection"), v.literal("setup"), v.literal("switch"), v.literal("pause")),
    mappings: v.optional(mappings),
    // Capture only the approved routing edges. No URLs, questions or credentials.
    routes: v.optional(v.object({
      workspaceId: v.string(),
      generation: v.number(),
      forms: v.array(v.object({ id: v.string(), calendars: v.array(v.string()) })),
      calendars: v.array(v.object({ id: v.string(), hosts: v.array(v.string()) })),
    })),
    invalidatedAt: v.optional(v.number()),
  })
    .index("by_tenantId_and_changedAt", ["tenantId", "changedAt"])
    .index("by_tenantId_and_invalidatedAt", ["tenantId", "invalidatedAt"])
    .index("by_tenantId_and_reason_and_changedAt", ["tenantId", "reason", "changedAt"])
    .index("by_tenantId_and_reason_and_version", ["tenantId", "reason", "version"]),

  // Calendly deliveries require invitee URIs. Calvana has neither invitees nor
  // one event per slot, so its receipt key is the provider's immutable event ID.
  calvanaReceipts: defineTable({
    tenantId: v.id("tenants"),
    workspaceId: v.string(),
    eventId: v.string(),
    subjectId: v.string(),
    type: v.string(),
    revision: v.number(),
    occurredAt: v.number(),
    receivedAt: v.number(),
    fromLog: v.optional(v.boolean()),
    attempts: v.optional(v.number()),
    baseline: v.optional(v.boolean()),
    snapshotHash: v.optional(v.string()),
    // Digest of the full invitation, excluding private links, when a linked copy was saved.
    snapshotInvitation: v.optional(v.string()),
    bindingHash: v.optional(v.string()),
    coveredBy: v.optional(v.id("calvanaReceipts")),
    // Only an original unlinked proposal superseded by a live creation.
    // The matching schedule revision and last event checked at approval.
    importReview: v.optional(v.object({
      key: v.string(), revision: v.number(), through: v.number(),
      // Only the decision and clocks survive. Display names stay on the original records.
      qualified: v.optional(v.object({
        version: v.literal("qualified-v1"), expiresAt: v.number(), labelsDiffer: v.boolean(),
        qualifiedAt: v.number(), bookedAt: v.number(),
      })),
    })),
    replayedDigest: v.optional(v.string()),
    // A schedule snapshot or sealed transfer that still needs provider history.
    // False distinguishes ordinary new rows from pre-deployment receipts.
    transferCheck: v.optional(v.boolean()),
    // The opposite delivery channel supplied an exact matching event.
    transferCorroborated: v.optional(v.literal(true)),
    // Automatic verification never reuses an owner's approval.
    transferAudit: v.optional(v.object({
      verifiedAt: v.number(), anchor: v.id("calvanaReceipts"), stamp: v.string(),
      // Only a verified replacement can be the start of a later chain.
      invitation: v.optional(v.string()),
      priorState: v.union(v.literal("held"), v.literal("pending"), v.literal("ignored")),
    })),
    // Keep the delivery identity separate from the local key of a conflict.
    // A verified transfer keeps its own delivery fingerprint after application.
    protectedDelivery: v.optional(v.object({
      kind: v.union(v.literal("reviewed"), v.literal("transfer"), v.literal("alias"), v.literal("conflict"),
        v.literal("change"), v.literal("snapshot")),
      providerId: v.string(),
      revision: v.number(),
      digest: v.string(),
    })),
    // Kept outside the proposal so earlier snapshots retain their exact projection.
    proposalRosterAt: v.optional(v.number()),
    // A booking update can be retried without a saved import proposal.
    reviewRosterAt: v.optional(v.number()),
    proposal: v.optional(
      v.object({
        fromId: v.optional(v.id("meetings")),
        before: v.optional(v.number()),
        beforeHost: v.optional(v.string()),
        after: v.optional(v.number()),
        afterHost: v.optional(v.string()),
        calendar: v.optional(v.string()),
        form: v.optional(v.string()),
        attendance: v.optional(v.string()),
        afterCloser: v.optional(v.string()),
        program: v.optional(v.string()),
        setupVersion: v.optional(v.number()),
        status: v.optional(v.string()),
        requiresOwner: v.boolean(),
      }),
    ),
    body: v.optional(v.string()), // sealed, discarded after processing
    state: deliveryState,
    reason: v.optional(v.string()),
    reviewedBy: v.optional(v.id("users")),
    reviewedAt: v.optional(v.number()),
    // A retry can turn an identity dispute into a historical proposal.
    suppressHoldAlert: v.optional(v.boolean()),
    meetingId: v.optional(v.id("meetings")),
    waitingFor: v.optional(v.id("bookingCommands")),
    identityKey: v.optional(v.string()),
  })
    // Index the original proposal, including legacy snapshots. Its age changes
    // without a write, so a stored history flag would go stale.
    .index("by_inbox", [
      "tenantId", "state", "waitingFor", "baseline", "proposal.requiresOwner", "reviewedAt", "proposal.after",
    ])
    .index("by_waitingFor", ["waitingFor"])
    .index("by_tenantId_and_eventId", ["tenantId", "eventId"])
    .index("by_tenantId_and_subjectId_and_type_and_digest", [
      "tenantId", "subjectId", "type", "protectedDelivery.digest",
    ])
    .index("by_tenantId_and_subjectId_and_revision", ["tenantId", "subjectId", "revision"])
    .index("by_tenantId_and_state_and_receivedAt", ["tenantId", "state", "receivedAt"])
    .index("by_tenantId_and_state_and_type_and_receivedAt", ["tenantId", "state", "type", "receivedAt"])
    .index("by_tenantId_and_identityKey_and_state", ["tenantId", "identityKey", "state", "occurredAt"])
    .index("by_tenantId_and_meetingId_and_state_and_type", ["tenantId", "meetingId", "state", "type"])
    .index("by_tenantId_and_subjectId_and_state_and_type_and_revision", [
      "tenantId", "subjectId", "state", "type", "revision",
    ])
    .index("by_tenantId_and_subjectId_and_state_and_revision", [
      "tenantId",
      "subjectId",
      "state",
      "revision",
    ]),

  // Provider cursor, never a second schedule. Each replacement advances the
  // reference to its active meeting, even if it moved to an earlier time.
  calvanaObjects: defineTable({
    tenantId: v.id("tenants"),
    workspaceId: v.string(),
    subjectId: v.string(),
    observed: v.number(),
    applied: v.number(),
    deleted: v.optional(v.boolean()),
    meetingId: v.optional(v.id("meetings")),
    leadId: v.optional(v.id("leads")),
    lastEventAt: v.optional(v.number()),
    lastType: v.optional(v.string()),
    prospectId: v.optional(v.string()),
    formId: v.optional(v.string()),
    bookingId: v.optional(v.string()),
    progress: v.optional(v.string()),
    spam: v.optional(v.boolean()),
    // The meeting and contact can have different people. Keep this reference
    // through merges and form deletion, independent of the review's status.
    contactReviewReceiptId: v.optional(v.id("calvanaReceipts")),
    // One admin decision for this live invitation. No reusable identity
    // answer. Old rows have no decision and continue through normal intake.
    heldReview: v.optional(v.object({
      kind: v.union(v.literal("person"), v.literal("setter"), v.literal("transfer")),
      key: v.string(), through: v.number(), receiptId: v.id("calvanaReceipts"),
      reviewedAt: v.number(), reviewedBy: v.id("users"),
    })),
    // Only on a completed submission. Earlier partial activity stays with
    // its original person and cannot supply the booked prospect's identity.
    setterReview: v.optional(v.object({
      receiptId: v.id("calvanaReceipts"), priorLeadId: v.optional(v.id("leads")),
    })),
    // One queue entry per unfinished submission. Never retain the private URL.
    cancellationReviewId: v.optional(v.id("calvanaReceipts")),
    recoveryAt: v.optional(v.number()),
    submittedAt: v.optional(v.number()),
    routedCalendarId: v.optional(v.string()),
    authorId: v.optional(v.string()),
    checkedAt: v.optional(v.number()),
    baselineAt: v.optional(v.number()),
    driftReceiptId: v.optional(v.id("calvanaReceipts")),
    transferReceiptId: v.optional(v.id("calvanaReceipts")),
    transferThrough: v.optional(v.number()),
    transferAttempt: v.optional(v.object({
      stamp: v.string(), count: v.number(), deadline: v.number(), receipt: v.id("calvanaReceipts"),
    })),
    reviewedThrough: v.optional(v.number()),
    // A reviewed event chain on an existing meeting. The schedule copy
    // remains the original import. No private provider fields are copied.
    linkedReview: v.optional(v.object({
      reviewedBy: v.id("users"),
      reviewedAt: v.number(),
      key: v.string(),
      anchor: v.number(),
      through: v.number(),
      effect: v.union(v.literal("cancel"), v.literal("attendance"), v.literal("move"), v.literal("cancelOnly"),
        v.literal("moveAttendance")),
      // Keep the approved slots and event times available after a later change or provider outage.
      joined: v.optional(v.object({
        middle: v.id("meetings"),
        expiresAt: v.number(),
        times: v.object({
          originalAt: v.number(), middleAt: v.number(), finalAt: v.number(),
          firstMovedAt: v.number(), middleJoinedAt: v.number(), secondMovedAt: v.number(),
          hostJoinedAt: v.number(), prospectJoinedAt: v.number(), recordedAt: v.number(),
        }),
      })),
      // The appointment kept at review time. Later moves have their own history.
      siblingAt: v.optional(v.number()),
      original: v.id("meetings"),
      final: v.id("meetings"),
      terminal: v.string(),
      copy: v.id("calvanaReceipts"),
      retired: v.optional(v.id("calvanaReceipts")),
      events: v.array(v.object({
        receipt: v.id("calvanaReceipts"),
        prior: deliveryState,
        action: v.union(v.literal("covered"), v.literal("applied")),
      })),
    })),
    linkedConflict: v.optional(v.id("calvanaReceipts")),
    // Reviewed history for an invitation that never became a CRM meeting.
    // The receipt IDs bind the original events, independently of later aliases.
    canceledBeforeImport: v.optional(v.object({
      reviewedBy: v.id("users"),
      reviewedAt: v.number(),
      canceledAt: v.number(),
      revision: v.number(),
      evidence: v.string(),
      receipts: v.array(v.id("calvanaReceipts")),
      terminal: v.object({ invitation: v.string(), stable: v.string(), slot: v.string(), status: v.string() }),
    })),
    // Compare a later rebooking without copying the reviewed URL into CRM records.
    reviewedSourceDigest: v.optional(v.string()),
    // The original receipt keeps the approving user and time. An exact
    // repeat can identify the earlier review without proving a new referral.
    campaignReview: v.optional(v.union(
      v.object({
        kind: v.literal("excludedAtBooking"),
        receiptId: v.id("calvanaReceipts"),
        bookingSetupId: v.id("bookingProviderChanges"),
        reviewSetupId: v.id("bookingProviderChanges"),
        evidence: v.string(),
      }),
      v.object({ kind: v.literal("possibleCarryover"), receiptId: v.id("calvanaReceipts") }),
    )),
  })
    .index("by_tenantId_and_subjectId", ["tenantId", "subjectId"])
    .index("by_tenantId_and_cancellationReviewId", ["tenantId", "cancellationReviewId"])
    .index("by_tenantId_and_recoveryAt", ["tenantId", "recoveryAt"])
    .index("by_tenantId_and_prospectId", ["tenantId", "prospectId"])
    .index("by_tenantId_and_leadId", ["tenantId", "leadId"]),

  bookingCommands: defineTable({
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    provider,
    requestId: v.string(),
    key: v.string(),
    fingerprint: v.string(),
    version: v.number(),
    generation: v.number(),
    operation: v.string(),
    // A repeated contact edit keeps the provider key but gets a new attempt.
    contactAttempt: v.optional(v.number()),
    providerBookingId: v.optional(v.string()),
    eventId: v.optional(v.string()),
    formId: v.optional(v.string()),
    calendarId: v.optional(v.string()),
    resolvedBy: v.optional(v.id("users")),
    resolvedAt: v.optional(v.number()),
    keyId: v.optional(v.string()),
    request: v.optional(v.string()),
    lock: v.optional(v.string()),
    expectedRevision: v.optional(v.number()),
    hostId: v.optional(v.string()),
    start: v.optional(v.number()),
    end: v.optional(v.number()),
    meetingId: v.optional(v.id("meetings")),
    opportunityId: v.optional(v.id("opportunities")),
    followUpId: v.optional(v.id("followUps")),
    state: v.union(v.literal("sending"), v.literal("sent"), v.literal("failed"), v.literal("uncertain")),
    createdAt: v.number(),
    updatedAt: v.number(),
    error: v.optional(v.string()),
  })
    .index("by_tenantId_and_requestId", ["tenantId", "requestId"])
    .index("by_tenantId_and_lock_and_createdAt", ["tenantId", "lock", "createdAt"])
    .index("by_tenantId_and_providerBookingId", ["tenantId", "providerBookingId"])
    .index("by_tenantId_and_provider_and_state_and_updatedAt", ["tenantId", "provider", "state", "updatedAt"])
    .index("by_tenantId_and_provider_and_state_and_operation_and_eventId",
      ["tenantId", "provider", "state", "operation", "eventId"])
    .index("by_tenantId_and_provider_and_calendarId_and_state_and_operation",
      ["tenantId", "provider", "calendarId", "state", "operation"])
    .index("by_tenantId_and_state", ["tenantId", "state"]),

  // Only tenants with an incomplete page need a checkpoint. Keep these
  // writes off the connection that every provider request reads.
  calvanaReceiptSweeps: defineTable({
    tenantId: v.id("tenants"),
    connectionId: v.id("calvanaConnections"),
    generation: v.number(),
    cutoff: v.number(),
    cursor: v.string(),
  }).index("by_tenantId", ["tenantId"]),

  calvanaBudgets: defineTable({
    tenantId: v.id("tenants"),
    name: v.string(),
    count: v.number(),
    resetAt: v.number(),
  }).index("by_tenantId_and_name", ["tenantId", "name"]),
};
