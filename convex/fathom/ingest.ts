import { v } from "convex/values";
import { z } from "zod";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { log, reportError } from "../lib/observability/log";
import {
  meetingSchema,
  parseTranscript,
  recordingFields,
  recordingInput,
  summarySchema,
} from "./validators";
import { matchRecording, nearOwnMeeting } from "./matching";
import { recordMatch } from "./recordings";
import { FathomRetry } from "./client";
import { FathomAuthLost, grantFetch } from "./tokens";
import { normalizeRecorderEmail, recorderVerdict } from "./ownership";
import { liveGrant } from "./grantLifecycle";

/**
 * Per-closer ingestion. A receipt (`fathomWebhookEvents` with `grantId`)
 * holds one delivery or one listed recording; `process` reads it, asks
 * `classify` whose it is, fetches what's missing with the grant's token and
 * hands it to `commit`. The recorder decides ownership, never the token:
 * see ownership.ts. Ingestion never writes to an existing recording.
 */
export const RECEIPT_LIFETIME_MS = 7 * 86_400_000;
/** A receipt no job has finished this long after it was due is stranded. */
export const STALE_AFTER_MS = 30 * 60_000;
export const MAX_ATTEMPTS = 8;
const TRANSCRIPT_DAYS = 90;

/**
 * Stores one receipt and schedules its processing, unless the same message
 * was already received. Returns false for a duplicate; the caller then
 * deletes the payload file it stored. `delayMs` spreads a listed page's
 * receipts so their transcript fetches don't all wait on the rate limit.
 */
export async function insertReceipt(
  ctx: MutationCtx,
  args: {
    grant: Doc<"fathomGrants">;
    webhookMessageId: string;
    payloadStorageId: Id<"_storage">;
    delayMs?: number;
  },
): Promise<boolean> {
  const duplicate = await ctx.db
    .query("fathomWebhookEvents")
    .withIndex("by_tenantId_and_webhookMessageId", (q) =>
      q.eq("tenantId", args.grant.tenantId).eq("webhookMessageId", args.webhookMessageId),
    )
    .unique();
  if (duplicate) return false;
  const now = Date.now();
  const delayMs = args.delayMs ?? 0;
  const eventId = await ctx.db.insert("fathomWebhookEvents", {
    tenantId: args.grant.tenantId,
    grantId: args.grant._id,
    webhookMessageId: args.webhookMessageId,
    receivedAt: now,
    payload: "",
    payloadStorageId: args.payloadStorageId,
    status: "pending",
    nextAttemptAt: now + delayMs + STALE_AFTER_MS,
    ...(args.webhookMessageId.startsWith("hist:") ? { fromHistory: true } : {}),
  });
  const processJobId = await ctx.scheduler.runAfter(delayMs, internal.fathom.ingest.process, {
    eventId,
  });
  await ctx.db.patch("fathomWebhookEvents", eventId, { processJobId });
  return true;
}

/** A delivery on a grant's webhook route. False if the grant no longer counts. */
export const receive = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    webhookMessageId: v.string(),
    payloadStorageId: v.id("_storage"),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const live = await liveGrant(ctx, a.grantId);
    if (!live) return false;
    const inserted = await insertReceipt(ctx, {
      grant: live.grant,
      webhookMessageId: a.webhookMessageId,
      payloadStorageId: a.payloadStorageId,
    });
    await ctx.db.patch("fathomCloserConnections", live.connection._id, {
      lastWebhookAt: Date.now(),
    });
    return inserted;
  },
});

export const event = internalQuery({
  args: { eventId: v.id("fathomWebhookEvents") },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id("fathomWebhookEvents"),
      tenantId: v.id("tenants"),
      grantId: v.optional(v.id("fathomGrants")),
      status: v.string(),
      payload: v.string(),
      payloadStorageId: v.optional(v.id("_storage")),
    }),
  ),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    return e
      ? {
          _id: e._id,
          tenantId: e.tenantId,
          grantId: e.grantId,
          status: e.status,
          payload: e.payload,
          payloadStorageId: e.payloadStorageId,
        }
      : null;
  },
});

/** Whether a receipt with this message id holds this payload file. */
export const receiptHoldsFile = internalQuery({
  args: {
    tenantId: v.id("tenants"),
    webhookMessageId: v.string(),
    payloadStorageId: v.id("_storage"),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const receipt = await ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_tenantId_and_webhookMessageId", (q) =>
        q.eq("tenantId", a.tenantId).eq("webhookMessageId", a.webhookMessageId),
      )
      .unique();
    return receipt?.payloadStorageId === a.payloadStorageId;
  },
});

export const exists = internalQuery({
  args: { tenantId: v.id("tenants"), fathomRecordingId: v.number() },
  returns: v.boolean(),
  handler: async (ctx, a) =>
    Boolean(
      await ctx.db
        .query("callRecordings")
        .withIndex("by_tenantId_and_fathomRecordingId", (q) =>
          q.eq("tenantId", a.tenantId).eq("fathomRecordingId", a.fathomRecordingId),
        )
        .unique(),
    ),
});

const isOpen = (e: Doc<"fathomWebhookEvents">) => e.status === "pending" || e.status === "failed";

/** The grant stopped counting while this receipt waited: it isn't retried. */
async function markFenced(ctx: MutationCtx, e: Doc<"fathomWebhookEvents">) {
  await ctx.db.patch("fathomWebhookEvents", e._id, {
    status: "failed",
    error: "The Fathom connection changed. Not retried.",
    nextAttemptAt: undefined,
  });
}

/** Someone else's recording, or one nobody can own yet: kept nowhere. */
async function discard(ctx: MutationCtx, e: Doc<"fathomWebhookEvents">) {
  if (e.payloadStorageId) await ctx.storage.delete(e.payloadStorageId);
  await ctx.db.delete("fathomWebhookEvents", e._id);
}

/**
 * Decides what happens to a receipt before anything is fetched:
 * - the closer's own call with a client: process it;
 * - their own internal call (no external invitee and none of their meetings at
 *   that time): drop it, keeping the 7-day trace call insights reads;
 * - someone else's call: discard it and count it;
 * - a login nobody owns yet, first seen on the closer's own-recordings
 *   webhook: hold it as a candidate for an admin to approve, and discard the
 *   call (the history import brings it back after approval).
 * A recording under the closer's Magnus email proves the account by itself.
 */
export const classify = internalMutation({
  args: {
    eventId: v.id("fathomWebhookEvents"),
    recorderEmail: v.string(),
    recorderName: v.optional(v.string()),
    hasExternalInvitee: v.boolean(),
    recordingStartAt: v.number(),
    recordingEndAt: v.number(),
    title: v.string(),
  },
  returns: v.union(v.null(), v.object({ userId: v.id("users") })),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    if (!e?.grantId || !isOpen(e)) return null;
    const live = await liveGrant(ctx, e.grantId);
    if (!live) {
      await markFenced(ctx, e);
      return null;
    }
    const { grant, connection, user } = live;
    const email = normalizeRecorderEmail(a.recorderEmail);
    const verdict = await recorderVerdict(ctx, grant, email);
    // Only a signed delivery on the closer's own-recordings webhook proves
    // whose account this is; a listing can include calls shared into it.
    const fromWebhook = e.webhookMessageId.startsWith("oauth:");
    if (verdict === "own") {
      if (fromWebhook && !grant.provenEmail && email === normalizeRecorderEmail(user.email)) {
        // The account is the closer's Magnus login: any waiting login was someone else's.
        await ctx.db.patch("fathomGrants", grant._id, {
          provenEmail: email,
          provenBy: "magnus_email",
          provenAt: Date.now(),
          candidate: undefined,
        });
        await ctx.db.patch("fathomCloserConnections", connection._id, { accountEmail: email });
      }
      // Internal only when Fathom saw no client and no meeting of theirs was at that time.
      if (
        !a.hasExternalInvitee &&
        !(await nearOwnMeeting(ctx, {
          tenantId: grant.tenantId,
          userId: grant.userId,
          recordingStartAt: a.recordingStartAt,
        }))
      ) {
        if (e.payloadStorageId) await ctx.storage.delete(e.payloadStorageId);
        await ctx.db.patch("fathomWebhookEvents", e._id, {
          status: "dropped",
          payload: "",
          payloadStorageId: undefined,
          processedAt: Date.now(),
          nextAttemptAt: undefined,
          droppedRecordedByEmail: email,
          droppedRecordingStartAt: a.recordingStartAt,
          droppedRecordingEndAt: a.recordingEndAt,
        });
        log.info("fathom.event.dropped", { tenantId: e.tenantId, reason: "internal_only" });
        return null;
      }
      return { userId: grant.userId };
    }
    const candidateWanted =
      verdict === "unknown" &&
      fromWebhook &&
      !grant.provenEmail &&
      !grant.candidate &&
      !(grant.rejectedEmails ?? []).includes(email);
    if (candidateWanted) {
      const nearby = await ctx.db
        .query("meetings")
        .withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt", (q) =>
          q
            .eq("tenantId", grant.tenantId)
            .eq("assignedCloserId", grant.userId)
            .gte("scheduledAt", a.recordingStartAt - 30 * 60_000)
            .lte("scheduledAt", a.recordingStartAt + 30 * 60_000),
        )
        .first();
      await ctx.db.patch("fathomGrants", grant._id, {
        candidate: {
          email,
          ...(a.recorderName ? { name: a.recorderName } : {}),
          seenAt: Date.now(),
          callTitle: a.title,
          recordingStartAt: a.recordingStartAt,
          matchedOwnMeeting: nearby !== null,
        },
      });
      log.info("fathom.account.candidate", {
        tenantId: e.tenantId,
        connectionId: connection._id,
      });
    } else if (!(verdict === "unknown" && grant.candidate?.email === email)) {
      await ctx.db.patch("fathomGrants", grant._id, {
        otherRecorderDrops: (grant.otherRecorderDrops ?? 0) + 1,
      });
      log.info("fathom.event.dropped", { tenantId: e.tenantId, reason: `recorder_${verdict}` });
    }
    await discard(ctx, e);
    return null;
  },
});

/**
 * Stores a new recording and matches it. Rechecks the grant and the owner,
 * since either can change while the transcript is fetched. An existing
 * recording is never written; a different owner is only logged.
 */
export const commit = internalMutation({
  args: {
    eventId: v.id("fathomWebhookEvents"),
    data: recordingInput,
    transcriptStorageId: v.optional(v.id("_storage")),
    transcriptLineCount: v.number(),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    if (!e?.grantId || !isOpen(e)) return false;
    const live = await liveGrant(ctx, e.grantId);
    if (!live) {
      await markFenced(ctx, e);
      return false;
    }
    const { grant, connection } = live;
    if ((await recorderVerdict(ctx, grant, a.data.recordedByEmail)) !== "own") {
      await discard(ctx, e);
      return false;
    }
    const existing = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_fathomRecordingId", (q) =>
        q.eq("tenantId", e.tenantId).eq("fathomRecordingId", a.data.fathomRecordingId),
      )
      .unique();
    await ctx.db.patch("fathomWebhookEvents", e._id, {
      status: "processed",
      processedAt: Date.now(),
      error: undefined,
      nextAttemptAt: undefined,
    });
    if (existing) {
      if (existing.recordedByUserId !== grant.userId)
        log.info("fathom.recording.other_owner", {
          tenantId: e.tenantId,
          recordingId: existing._id,
          grantId: grant._id,
        });
      return false;
    }
    const match = await matchRecording(ctx, {
      tenantId: e.tenantId,
      userId: grant.userId,
      ...a.data,
    });
    const occupied = match
      ? await ctx.db
          .query("callRecordings")
          .withIndex("by_meetingId", (q) => q.eq("meetingId", match.meetingId))
          .first()
      : null;
    const acceptedMatch = occupied ? null : match;
    const { hasExternalInvitee: _external, meetingUrl: _url, ...data } = a.data;
    const now = Date.now();
    const expired = data.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000 <= now;
    const recordingId = await ctx.db.insert("callRecordings", {
      tenantId: e.tenantId,
      recordedByUserId: grant.userId,
      ...data,
      transcriptStorageId: a.transcriptStorageId,
      transcriptLineCount: a.transcriptLineCount,
      ...(expired ? { transcriptDeletedAt: now } : {}),
      ...(a.transcriptStorageId
        ? { transcriptExpiresAt: data.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000 }
        : {}),
      matchStatus: acceptedMatch ? "matched" : "unmatched",
      ...acceptedMatch,
      matchedAt: acceptedMatch ? now : undefined,
      rawEventId: e._id,
      createdAt: now,
    });
    if ((connection.lastOwnRecordingAt ?? 0) < data.recordingEndAt)
      await ctx.db.patch("fathomCloserConnections", connection._id, {
        lastOwnRecordingAt: data.recordingEndAt,
      });
    if (acceptedMatch)
      await recordMatch(ctx, {
        tenantId: e.tenantId,
        meetingId: acceptedMatch.meetingId,
        recordingId,
      });
    log.info("fathom.recording.processed", {
      tenantId: e.tenantId,
      recordingId,
      matched: Boolean(acceptedMatch),
    });
    return true;
  },
});

/**
 * A processing attempt failed. Rate limits and outages retry within the
 * receipt's 7-day life; other errors retry up to eight times; a lost
 * authorization doesn't retry (reconnecting re-imports 30 days). The
 * retry's job id is kept so the sweep never schedules a second copy.
 */
export const fail = internalMutation({
  args: {
    eventId: v.id("fathomWebhookEvents"),
    retryMs: v.number(),
    retryable: v.boolean(),
    final: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    if (!e || !isOpen(e)) return null;
    const attempts = (e.attempts ?? 0) + 1;
    const now = Date.now();
    const canRetry =
      !a.final &&
      e.receivedAt + RECEIPT_LIFETIME_MS > now + a.retryMs &&
      (a.retryable || attempts < MAX_ATTEMPTS);
    if (!canRetry) {
      await ctx.db.patch("fathomWebhookEvents", e._id, {
        status: "failed",
        attempts,
        error: "Processing failed and won't be retried.",
        nextAttemptAt: undefined,
      });
      return null;
    }
    const processJobId = await ctx.scheduler.runAfter(a.retryMs, internal.fathom.ingest.process, {
      eventId: e._id,
    });
    await ctx.db.patch("fathomWebhookEvents", e._id, {
      status: "failed",
      attempts,
      error: "Processing failed. Retry scheduled.",
      nextAttemptAt: now + a.retryMs + STALE_AFTER_MS,
      processJobId,
    });
    return null;
  },
});

export const process = internalAction({
  args: { eventId: v.id("fathomWebhookEvents") },
  returns: v.null(),
  handler: async (ctx, a) => {
    const e = await ctx.runQuery(internal.fathom.ingest.event, a);
    if (!e?.grantId || (e.status !== "pending" && e.status !== "failed")) return null;
    const grantId = e.grantId;
    let transcriptStorageId: Id<"_storage"> | undefined;
    try {
      const raw = e.payloadStorageId
        ? await (await ctx.storage.get(e.payloadStorageId))?.text()
        : e.payload;
      if (!raw) throw new Error("Fathom payload missing");
      const data = meetingSchema.parse(JSON.parse(raw));
      const fields = recordingFields(data);
      const target = await ctx.runMutation(internal.fathom.ingest.classify, {
        eventId: e._id,
        recorderEmail: fields.recordedByEmail,
        ...(fields.recorderDisplayName ? { recorderName: fields.recorderDisplayName } : {}),
        hasExternalInvitee: fields.hasExternalInvitee,
        recordingStartAt: fields.recordingStartAt,
        recordingEndAt: fields.recordingEndAt,
        title: fields.title,
      });
      if (!target) return null;
      // Fetch only what the payload left out, and nothing for a stored call.
      const already = await ctx.runQuery(internal.fathom.ingest.exists, {
        tenantId: e.tenantId,
        fathomRecordingId: data.recording_id,
      });
      // OAuth apps can't have summaries or transcripts included, so a null
      // may only mean "not included": fetch them per recording.
      // https://developers.fathom.ai/api-reference/recordings/get-summary and get-transcript.
      if (!already && data.default_summary == null) {
        const response = await grantFetch(
          ctx,
          grantId,
          `/recordings/${data.recording_id}/summary`,
          {},
          { heavy: true },
        );
        fields.summaryMarkdown =
          z.object({ summary: summarySchema.nullish() }).parse(await response.json()).summary
            ?.markdown_formatted ?? undefined;
      }
      let lines = data.transcript ? parseTranscript(data.transcript) : [];
      const expired = fields.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000 <= Date.now();
      if (!already && !expired && data.transcript == null) {
        const response = await grantFetch(
          ctx,
          grantId,
          `/recordings/${data.recording_id}/transcript`,
          {},
          { heavy: true },
        );
        const result = z.object({ transcript: z.unknown() }).parse(await response.json());
        lines = parseTranscript(result.transcript ?? []);
      }
      if (!already && !expired && lines.length)
        transcriptStorageId = await ctx.storage.store(
          new Blob([JSON.stringify(lines)], { type: "application/json" }),
        );
      const used = await ctx.runMutation(internal.fathom.ingest.commit, {
        eventId: e._id,
        data: fields,
        transcriptStorageId,
        transcriptLineCount: lines.length,
      });
      if (!used && transcriptStorageId) await ctx.storage.delete(transcriptStorageId);
    } catch (error) {
      if (transcriptStorageId) await ctx.storage.delete(transcriptStorageId);
      if (error instanceof FathomRetry && error.status === undefined)
        // Magnus's own pacing asked to wait: routine during a history import.
        log.info("fathom.event.waiting", { tenantId: e.tenantId, eventId: e._id });
      else
        // Never log a validation error: it can contain transcript or invitee text.
        reportError(
          "fathom.event.failed",
          new Error(
            error instanceof FathomRetry || error instanceof FathomAuthLost
              ? error.message
              : "Fathom event processing failed",
          ),
          { tenantId: e.tenantId, eventId: e._id, integration: "fathom" },
        );
      await ctx.runMutation(internal.fathom.ingest.fail, {
        eventId: e._id,
        retryMs: error instanceof FathomRetry ? error.delayMs : 60_000,
        retryable: error instanceof FathomRetry,
        final: error instanceof FathomAuthLost,
      });
    }
    return null;
  },
});
