import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  type MutationCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { headerFor } from "../callInsights/trigger";
import { FATHOM_BASE, FathomRetry } from "./client";
import { reportError, log } from "../lib/observability/log";
import { timeoutSignal } from "../lib/timeoutSignal";

/**
 * Call insights keeps the prospect's words only as long as the transcript.
 * A recording it never read has nothing to delete, so nothing is scheduled.
 */
export async function purgeInsightsWithTranscript(ctx: MutationCtx, recordingId: Id<"callRecordings">) {
  try {
    if (!(await headerFor(ctx, recordingId))) return;
    await ctx.scheduler.runAfter(0, internal.callInsights.maintenance.purgeRecording, {
      recordingId,
    });
  } catch (error) {
    // The transcript purge must finish whatever happens here.
    reportError("call_insights.purge_hook_failed", error, { recordingId, severity: "warning" });
  }
}

/**
 * Deletes a webhook the team key registered, using the key it was queued
 * with. It reads no row, so deletions queued before the switch still run
 * after the team-key rows are gone. A 4xx other than 429 is final (the key
 * no longer works, or the webhook is gone); the owner deletes any remaining
 * webhook in Fathom's settings. The cleanup PR deletes this function.
 */
export const deleteWebhook = internalAction({
  args: {
    connectionId: v.id("tenantFathomConnections"),
    apiKey: v.string(),
    webhookId: v.string(),
    attempt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    try {
      // https://developers.fathom.ai/api-reference/webhooks/delete-a-webhook
      const response = await fetch(
        `${FATHOM_BASE}/webhooks/${encodeURIComponent(a.webhookId)}`,
        {
          method: "DELETE",
          headers: { "X-Api-Key": a.apiKey },
          signal: timeoutSignal(20_000),
        },
      ).catch(() => {
        throw new FathomRetry(60_000);
      });
      await response.body?.cancel();
      log.info("fathom.legacy_webhook.delete", {
        connectionId: a.connectionId,
        status: response.status,
      });
      if (response.ok || response.status === 404) return null;
      if (response.status === 429 || response.status >= 500) {
        const seconds = Number(response.headers.get("Retry-After"));
        throw new FathomRetry(
          Math.max(60_000, Number.isFinite(seconds) ? seconds * 1000 : 0),
          response.status,
        );
      }
      log.warn("fathom.legacy_webhook.delete_refused", {
        connectionId: a.connectionId,
        status: response.status,
      });
    } catch (error) {
      reportError(
        "fathom.webhook.delete_failed",
        new Error("Fathom old webhook deletion failed"),
        { connectionId: a.connectionId, integration: "fathom" },
      );
      if (a.attempt < 8)
        await ctx.scheduler.runAfter(
          error instanceof FathomRetry ? error.delayMs : 60_000,
          internal.fathom.maintenance.deleteWebhook,
          { ...a, attempt: a.attempt + 1 },
        );
    }
    return null;
  },
});

export const purge = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    let more = false,
      deleted = 0,
      transcripts = 0;
    for (const status of [
      "pending",
      "processed",
      "dropped",
      "failed",
    ] as const) {
      const rows = await ctx.db
        .query("fathomWebhookEvents")
        .withIndex("by_status_and_receivedAt", (q) =>
          q.eq("status", status).lt("receivedAt", Date.now() - 7 * 86400_000),
        )
        .take(25);
      for (const row of rows) {
        if (row.payloadStorageId)
          await ctx.storage.delete(row.payloadStorageId);
        await ctx.db.delete("fathomWebhookEvents", row._id);
        deleted++;
      }
      more ||= rows.length === 25;
    }
    const held = await ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_status_and_holdUntil", (q) =>
        q.eq("status", "held").lte("holdUntil", Date.now()),
      )
      .take(25);
    for (const row of held) {
      if (row.payloadStorageId) await ctx.storage.delete(row.payloadStorageId);
      await ctx.db.delete("fathomWebhookEvents", row._id);
      deleted++;
    }
    more ||= held.length === 25;
    const recordings = await ctx.db
      .query("callRecordings")
      .withIndex("by_transcriptExpiresAt", (q) =>
        q.gt("transcriptExpiresAt", 0).lte("transcriptExpiresAt", Date.now()),
      )
      .take(25);
    for (const row of recordings) {
      if (row.transcriptStorageId)
        await ctx.storage.delete(row.transcriptStorageId);
      await ctx.db.patch("callRecordings", row._id, {
        transcriptStorageId: undefined,
        transcriptDeletedAt: Date.now(),
        transcriptExpiresAt: undefined,
      });
      await purgeInsightsWithTranscript(ctx, row._id);
      transcripts++;
    }
    more ||= recordings.length === 25;
    // Compatibility with the base schema: old rows may lack transcriptExpiresAt.
    // This bounded fallback makes progress by setting transcriptDeletedAt even when no file remains.
    const legacy = await ctx.db
      .query("callRecordings")
      .withIndex("by_transcriptDeletedAt_and_createdAt", (q) =>
        q
          .eq("transcriptDeletedAt", undefined)
          .lt("createdAt", Date.now() - 90 * 86400_000),
      )
      .take(25);
    for (const row of legacy) {
      if (row.transcriptStorageId)
        await ctx.storage.delete(row.transcriptStorageId);
      await ctx.db.patch("callRecordings", row._id, {
        transcriptStorageId: undefined,
        transcriptDeletedAt: Date.now(),
        transcriptExpiresAt: undefined,
      });
      await purgeInsightsWithTranscript(ctx, row._id);
      transcripts++;
    }
    more ||= legacy.length === 25;
    if (more)
      await ctx.scheduler.runAfter(0, internal.fathom.maintenance.purge, {});
    log.info("fathom.purge.batch", {
      deletedEvents: deleted,
      transcripts,
      continued: more,
    });
    return null;
  },
});
