import { defineTable } from "convex/server";
import { v } from "convex/values";
import { autoRule, deskReason, matchMethod } from "./validators";

/** A page-by-page sync window on a grant: live or history (closerSync.ts). */
export const syncSlot = v.object({
  fromMs: v.number(),
  toMs: v.number(),
  // Recorder emails the listing asks Fathom for: the closer's Magnus email
  // and, once an admin approved it, their Fathom login.
  emails: v.array(v.string()),
  cursor: v.optional(v.string()),
  holder: v.optional(v.string()),
  leaseUntil: v.optional(v.number()),
  epoch: v.number(),
  startedAt: v.number(),
});

/**
 * Fathom recordings in Magnus (docs/plans/closer-assistant.md §4.1, §6.5;
 * docs/reviews/fathom-closer-oauth.html for the per-closer connection).
 */
export const fathomTables = {
  // One row per closer who ever started connecting Fathom. What Profile and
  // the admin table read: no tokens, no secrets.
  fathomCloserConnections: defineTable({
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    status: v.union(
      v.literal("active"),
      v.literal("needs_reconnect"),
      v.literal("disconnecting"),
      v.literal("disconnected"),
    ),
    // Bumped by every activation, disconnect and fence, so a sign-in that
    // started before one of those can't activate after it.
    revision: v.number(),
    currentGrantId: v.optional(v.id("fathomGrants")),
    // Display copy of the current grant's proven Fathom login.
    accountEmail: v.optional(v.string()),
    previousAccountEmails: v.optional(v.array(v.string())),
    connectedAt: v.optional(v.number()),
    statusChangedAt: v.optional(v.number()),
    disconnectedAt: v.optional(v.number()),
    disconnectedByUserId: v.optional(v.id("users")),
    disconnectReason: v.optional(
      v.union(
        v.literal("self"),
        v.literal("admin"),
        v.literal("deactivated"),
        v.literal("role_changed"),
      ),
    ),
    lastWebhookAt: v.optional(v.number()),
    lastSyncedAt: v.optional(v.number()),
    lastOwnRecordingAt: v.optional(v.number()),
    lastErrorCode: v.optional(v.string()),
    // Set only after a 429, so the per-closer pacing slows down and waits.
    cooldownUntil: v.optional(v.number()),
    heavySlowUntil: v.optional(v.number()),
  })
    .index("by_tenantId_and_userId", ["tenantId", "userId"])
    .index("by_status", ["status"]),

  // One row per Fathom authorization. Never returned by a public function.
  // A reconnect makes a new row and moves the connection's pointer; the old
  // row keeps its tokens only until its webhook is deleted.
  fathomGrants: defineTable({
    tenantId: v.id("tenants"),
    connectionId: v.id("fathomCloserConnections"),
    userId: v.id("users"),
    // Random, made before the row exists; binds each ciphertext to this grant.
    grantKey: v.string(),
    state: v.union(v.literal("active"), v.literal("retired")),
    accessTokenEnc: v.optional(v.string()),
    refreshTokenEnc: v.optional(v.string()),
    accessExpiresAt: v.optional(v.number()),
    tokenVersion: v.number(),
    refreshLease: v.optional(
      v.object({
        holder: v.string(),
        until: v.number(),
        dispatchedAt: v.optional(v.number()),
      }),
    ),
    lastAuthOkAt: v.optional(v.number()),
    lastRefreshOkAt: v.optional(v.number()),
    // The token version at which this grant lost Fathom's authorization, so
    // a refresh that completes late at that version can undo it.
    authLostAtVersion: v.optional(v.number()),
    // The webhook: the route key is random per registration; only its hash
    // is stored. No secret yet means a registration is in flight.
    routeKeyHash: v.optional(v.string()),
    routeReservedAt: v.optional(v.number()),
    webhookId: v.optional(v.string()),
    webhookSecretEnc: v.optional(v.string()),
    webhookTriggers: v.optional(v.array(v.string())),
    // Whose Fathom login this grant is. A recording under the closer's
    // Magnus email proves it; any other login needs an admin's approval.
    provenEmail: v.optional(v.string()),
    provenBy: v.optional(v.union(v.literal("magnus_email"), v.literal("admin"))),
    provenAt: v.optional(v.number()),
    provenByUserId: v.optional(v.id("users")),
    candidate: v.optional(
      v.object({
        email: v.string(),
        name: v.optional(v.string()),
        seenAt: v.number(),
        callTitle: v.optional(v.string()),
        recordingStartAt: v.optional(v.number()),
        matchedOwnMeeting: v.boolean(),
      }),
    ),
    rejectedEmails: v.optional(v.array(v.string())),
    otherRecorderDrops: v.optional(v.number()),
    // Sync position. Live sync re-lists from the watermark minus six hours;
    // history runs once on connect and again after an approval.
    liveWatermark: v.number(),
    live: v.optional(syncSlot),
    history: v.optional(syncSlot),
    historyEpoch: v.number(),
    historyDoneAt: v.optional(v.number()),
    // Undefined means true; false after Fathom rejected the flag.
    listActionItems: v.optional(v.boolean()),
    retiredAt: v.optional(v.number()),
    cleanupDueAt: v.optional(v.number()),
    cleanupAttempts: v.optional(v.number()),
    cleanupLeaseUntil: v.optional(v.number()),
    cleanupDoneAt: v.optional(v.number()),
  })
    .index("by_connectionId", ["connectionId"])
    .index("by_routeKeyHash", ["routeKeyHash"])
    .index("by_state", ["state"])
    .index("by_cleanupDueAt", ["cleanupDueAt"])
    .index("by_tenantId_and_provenEmail_and_state", ["tenantId", "provenEmail", "state"]),

  // One row per sign-in attempt, used once and deleted after it expires.
  fathomOAuthStates: defineTable({
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    connectionId: v.id("fathomCloserConnections"),
    connectionRevision: v.number(),
    stateHash: v.string(),
    nonceHash: v.string(),
    redirectUri: v.string(),
    pkceVerifierEnc: v.optional(v.string()),
    expiresAt: v.number(),
    consumedAt: v.optional(v.number()),
  })
    .index("by_tenantId", ["tenantId"])
    .index("by_stateHash", ["stateHash"])
    .index("by_expiresAt", ["expiresAt"]),

  // One row per tenant, like tenantCalendlyConnections. Only internal
  // functions read the key and the webhook secret; the browser sees keyLast4.
  tenantFathomConnections: defineTable({
    tenantId: v.id("tenants"),
    apiKey: v.string(),
    keyLast4: v.string(),
    keyHolderEmail: v.optional(v.string()),
    keyHolderIsAccountAdmin: v.optional(v.boolean()),
    webhookId: v.optional(v.string()),
    webhookSecret: v.optional(v.string()),
    triggeredFor: v.array(v.string()),
    connectionStatus: v.union(
      v.literal("connected"),
      v.literal("invalid_key"),
      v.literal("disconnected"),
    ),
    lastWebhookAt: v.optional(v.number()),
    lastReconciledAt: v.optional(v.number()),
    lastMemberSyncAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    connectedByUserId: v.id("users"),
    connectedAt: v.number(),
    // Additive operational state. No existing row needs a backfill.
    operationToken: v.optional(v.string()),
    operationUntil: v.optional(v.number()),
    nextRequestAt: v.optional(v.number()),
    reconcileToken: v.optional(v.string()),
    reconcileUntil: v.optional(v.number()),
    droppedCount: v.optional(v.number()),
    healthWarnings: v.optional(v.array(v.string())),
  })
    .index("by_tenantId", ["tenantId"])
    .index("by_connectionStatus", ["connectionStatus"]),

  // Fathom's roster, like calendlyOrgMembers. Not a staff table: it mirrors a
  // vendor roster, links each member to a user, and holds no role.
  fathomOrgMembers: defineTable({
    tenantId: v.id("tenants"),
    email: v.string(),
    name: v.optional(v.string()),
    fathomTeam: v.optional(v.string()),
    // Only when the key holder is an account admin.
    viewAccessLevel: v.optional(v.string()),
    settingsAccessLevel: v.optional(v.string()),
    matchedUserId: v.optional(v.id("users")),
    ignored: v.boolean(),
    lastSyncedAt: v.number(),
  })
    .index("by_tenantId_and_email", ["tenantId", "email"])
    .index("by_tenantId_and_matchedUserId", ["tenantId", "matchedUserId"]),

  // Raw deliveries, kept until processed and purged after 7 days.
  fathomWebhookEvents: defineTable({
    tenantId: v.id("tenants"),
    // Team-key receipts only; PR 2 removes it once no row has it.
    connectionId: v.optional(v.id("tenantFathomConnections")),
    // Per-closer receipts: the grant that received or listed the recording.
    grantId: v.optional(v.id("fathomGrants")),
    webhookMessageId: v.string(),
    receivedAt: v.number(),
    payload: v.string(),
    payloadStorageId: v.optional(v.id("_storage")),
    attempts: v.optional(v.number()),
    status: v.union(
      v.literal("pending"),
      v.literal("processed"),
      v.literal("dropped"),
      v.literal("held"),
      v.literal("failed"),
    ),
    holdUntil: v.optional(v.number()),
    processedAt: v.optional(v.number()),
    error: v.optional(v.string()),
    // The trace a dropped internal-only recording leaves, so a no-show check
    // can tell the closer made another recording around the meeting. No
    // content; purged with the row after 7 days.
    droppedRecordedByEmail: v.optional(v.string()),
    droppedRecordingStartAt: v.optional(v.number()),
    droppedRecordingEndAt: v.optional(v.number()),
    // When the sweep may look at this receipt again, and the job processing
    // it, so a crashed worker's receipt is retried but never twice at once.
    nextAttemptAt: v.optional(v.number()),
    processJobId: v.optional(v.id("_scheduled_functions")),
    // Listed by a history import (`hist:` ids), so the rate stays provisional
    // until every one of them is done.
    fromHistory: v.optional(v.boolean()),
    // Times the sweep restarted this receipt after its job died.
    strandedRetries: v.optional(v.number()),
  })
    .index("by_tenantId_and_webhookMessageId", ["tenantId", "webhookMessageId"])
    .index("by_grantId_and_status_and_nextAttemptAt", [
      "grantId",
      "status",
      "nextAttemptAt",
    ])
    // A grant's history-import receipts still pending or waiting to retry.
    .index("by_grantId_and_fromHistory_and_status_and_nextAttemptAt", [
      "grantId",
      "fromHistory",
      "status",
      "nextAttemptAt",
    ])
    .index("by_status_and_holdUntil", ["status", "holdUntil"])
    .index("by_status_and_receivedAt", ["status", "receivedAt"])
    .index("by_tenantId_and_status_and_receivedAt", [
      "tenantId",
      "status",
      "receivedAt",
    ]),

  // One Fathom recording, or one prospect's part of one. It keeps only its
  // meeting: the deal and the person come from the meeting, so a merge or a
  // deal move needs nothing here.
  //
  // A closer who stays in one Zoom room records several prospects in one
  // file. Such a recording is the "source": it has no `meetingId`, and each
  // meeting it belongs to gets a "part" row (`sourceRecordingId` set) that
  // holds only that prospect's lines once the split is verified. Everything
  // that reads a recording by meeting therefore reads one prospect, or
  // nothing (docs/plans/fathom-shared-recordings.md).
  callRecordings: defineTable({
    tenantId: v.id("tenants"),
    // Team-key recordings only; PR 2 removes it once no row has it.
    connectionId: v.optional(v.id("tenantFathomConnections")),
    recordedByUserId: v.optional(v.id("users")),
    recordedByEmail: v.string(),
    // Fathom's name for the recorder, which call insights uses to tell the
    // closer's voice from the prospect's.
    recorderDisplayName: v.optional(v.string()),
    meetingId: v.optional(v.id("meetings")),
    fathomRecordingId: v.number(),
    url: v.string(),
    shareUrl: v.string(),
    title: v.string(),
    meetingTitle: v.optional(v.string()),
    scheduledStartAt: v.optional(v.number()),
    scheduledEndAt: v.optional(v.number()),
    recordingStartAt: v.number(),
    recordingEndAt: v.number(),
    transcriptExpiresAt: v.optional(v.number()),
    summaryMarkdown: v.optional(v.string()),
    actionItems: v.optional(
      v.array(
        v.object({
          description: v.string(),
          assigneeEmail: v.optional(v.string()),
          timestamp: v.optional(v.string()),
        }),
      ),
    ),
    // The transcript lives in file storage: a document caps at 1 MiB.
    transcriptStorageId: v.optional(v.id("_storage")),
    transcriptLanguage: v.optional(v.string()),
    transcriptLineCount: v.optional(v.number()),
    transcriptDeletedAt: v.optional(v.number()),
    // Fathom's invitee list, for matching and reassignment only. Not a copy
    // of the person's identifiers, and nothing reads it as identity.
    inviteeEmails: v.array(v.string()),
    matchStatus: v.union(
      v.literal("matched"),
      v.literal("unmatched"),
      v.literal("ignored"),
    ),
    matchMethod: v.optional(matchMethod),
    // A person has decided about this recording at some point. It survives an
    // undo, and automation never moves or dismisses a marked recording.
    humanDecided: v.optional(v.literal(true)),
    // Why it is waiting or was set aside, as the matcher last saw it.
    deskReason: v.optional(deskReason),
    // The rule that made the current automatic decision. Cleared by any person's decision.
    autoRule: v.optional(autoRule),
    rawEventId: v.optional(v.id("fathomWebhookEvents")),
    createdAt: v.number(),
    matchedAt: v.optional(v.number()),
    matchedByUserId: v.optional(v.id("users")),
    // A part row: the source it was cut from. A part never has a summary or
    // action items, and has a transcript only after its range is verified.
    sourceRecordingId: v.optional(v.id("callRecordings")),
    // The part's verified range of the source transcript. Half-open in lines;
    // the times are offsets from the source's start.
    slice: v.optional(
      v.object({
        startLine: v.number(),
        endLineExclusive: v.number(),
        startMs: v.number(),
        endMs: v.number(),
        // Lines inside the range that were left out: a stray word from someone else.
        omitLines: v.optional(v.array(v.number())),
        verifiedBy: v.union(v.literal("consensus"), v.literal("manual")),
        verifiedByUserId: v.optional(v.id("users")),
        // The tenant's split epoch when the models agreed. A consensus slice
        // from an older epoch is never read.
        epoch: v.optional(v.number()),
      }),
    ),
    // A source row: "shared" once it has, or may have, more than one call.
    // Sticky: nothing reads a shared source's transcript by meeting again.
    scope: v.optional(v.union(v.literal("single"), v.literal("shared"))),
    // Bumped by every change to a source's parts; the lock a review dialog
    // and a split job check before writing.
    partsRevision: v.optional(v.number()),
    // Set while a person needs to check where this source's calls start and end.
    reviewState: v.optional(v.literal("needs_review")),
    reviewReason: v.optional(
      v.union(
        v.literal("split_needed"),
        v.literal("split_disagreed"),
        v.literal("split_failed"),
        v.literal("manual_split_exists"),
      ),
    ),
    // Meetings time alone points to; a person confirms or ignores them.
    suggestedMeetingIds: v.optional(v.array(v.id("meetings"))),
    // Meetings a person removed or refused; automation never links them again.
    rejectedMeetingIds: v.optional(v.array(v.id("meetings"))),
    // What a person's decision about a whole recording replaced, so it can be
    // put back exactly. Only counts while `partsRevision` is still `revision`.
    decidedFrom: v.optional(
      v.object({
        revision: v.number(),
        scope: v.optional(v.union(v.literal("single"), v.literal("shared"))),
        suggestedMeetingIds: v.optional(v.array(v.id("meetings"))),
        rejectedMeetingIds: v.optional(v.array(v.id("meetings"))),
        matchedByUserId: v.optional(v.id("users")),
        // The meetings of the calls a "Not a sales call" took off a recording
        // of several calls: putting it back gives them waiting calls again.
        partMeetingIds: v.optional(v.array(v.id("meetings"))),
      }),
    ),
  })
    .index("by_tenantId_and_recordedByUserId_and_matchStatus", [
      "tenantId",
      "recordedByUserId",
      "matchStatus",
    ])
    .index("by_tenantId_and_matchStatus_and_createdAt", [
      "tenantId",
      "matchStatus",
      "createdAt",
    ])
    .index("by_meetingId", ["meetingId"])
    .index("by_sourceRecordingId_and_matchStatus", ["sourceRecordingId", "matchStatus"])
    .index("by_tenantId_and_slice_verifiedBy", ["tenantId", "slice.verifiedBy"])
    .index("by_tenantId_and_reviewState", ["tenantId", "reviewState"])
    .index("by_tenantId_and_recordedByUserId_and_reviewState", [
      "tenantId",
      "recordedByUserId",
      "reviewState",
    ])
    .index("by_tenantId_and_fathomRecordingId", [
      "tenantId",
      "fathomRecordingId",
    ])
    // Finds what one rule decided alone, to list it or take it back.
    .index("by_tenantId_and_autoRule_and_createdAt", ["tenantId", "autoRule", "createdAt"])
    .index("by_transcriptExpiresAt", ["transcriptExpiresAt"])
    .index("by_transcriptDeletedAt_and_createdAt", [
      "transcriptDeletedAt",
      "createdAt",
    ]),

  // One check of where the calls in a shared recording start and end. Three
  // models vote; rows hold ids, numbers and enums only, never transcript text.
  fathomSplitJobs: defineTable({
    tenantId: v.id("tenants"),
    recordingId: v.id("callRecordings"),
    partsRevision: v.number(),
    epoch: v.number(),
    mode: v.union(v.literal("shadow"), v.literal("auto")),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("agreed"),
      v.literal("disagreed"),
      v.literal("failed"),
      v.literal("stale"),
    ),
    reason: v.optional(v.string()),
    claim: v.optional(v.object({ token: v.string(), leaseUntil: v.number() })),
    attempts: v.number(),
    votes: v.array(
      v.object({
        voter: v.union(v.literal("gpt"), v.literal("claude"), v.literal("jev")),
        outcome: v.union(
          v.literal("ok"),
          v.literal("busy"),
          v.literal("refused"),
          v.literal("invalid"),
        ),
        // Indexes of the cut candidates this voter called a boundary.
        boundaries: v.array(v.number()),
        missedBoundaryTurn: v.optional(v.number()),
        reservedMicroUsd: v.number(),
        costMicroUsd: v.optional(v.number()),
      }),
    ),
    // What the three agreed on, kept for the shadow report: per part, the
    // meeting and its line range.
    result: v.optional(
      v.array(
        v.object({
          meetingId: v.id("meetings"),
          startLine: v.number(),
          endLineExclusive: v.number(),
          omitLines: v.optional(v.array(v.number())),
        }),
      ),
    ),
    spentMicroUsd: v.number(),
    // What earlier attempts of this job cost: a retry asks every voter again.
    carriedMicroUsd: v.optional(v.number()),
    // Part files a worker stored and hasn't handed over yet. If it dies, the
    // recovery pass deletes them: nothing else knows they exist.
    stagedStorageIds: v.optional(v.array(v.id("_storage"))),
    createdAt: v.number(),
    finishedAt: v.optional(v.number()),
  })
    .index("by_recordingId_and_partsRevision", ["recordingId", "partsRevision"])
    .index("by_tenantId_and_createdAt", ["tenantId", "createdAt"])
    .index("by_status_and_createdAt", ["status", "createdAt"]),
};
