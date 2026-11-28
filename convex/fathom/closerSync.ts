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
import { FathomRetry } from "./client";
import { liveGrant, retireGrant, startDisconnect } from "./grantLifecycle";
import { insertReceipt, MAX_ATTEMPTS, RECEIPT_LIFETIME_MS, STALE_AFTER_MS } from "./ingest";
import { listingEmails, normalizeRecorderEmail } from "./ownership";
import { syncSlot } from "./schema";
import {
  deleteGrantWebhook,
  FathomAuthLost,
  FathomRequestRejected,
  grantFetch,
  registerGrantWebhook,
} from "./tokens";

/**
 * Keeps each closer's grant in step with Fathom. Every 30 minutes the sweep
 * opens a `live` slot per active grant (the watermark minus six hours to
 * now); a `history` slot (30 days) opens on connect and again after an admin
 * approves a login. A slot is listed page by page; each page's new recordings
 * become receipts that ingest.ts processes. A worker holds a slot by its
 * `holder` and a lease; a checkpoint that finds another holder, another
 * epoch or another cursor writes nothing.
 *
 * The sweep also retries stranded receipts, re-registers missing webhooks,
 * disconnects users who are no longer active closers, cleans up retired
 * grants and prunes old sign-in attempts.
 */
const SWEEP_PAGE = 20;
const LIVE_LOOKBACK_MS = 6 * 3_600_000;
const SLOT_LEASE_MS = 10 * 60_000;
const ROUTE_RESERVATION_MS = 10 * 60_000;
const STRANDED_PER_GRANT = 10;
const MAX_PAGE_ATTEMPTS = 8;
const PAGE_SPACING_MS = 2_000;
// One transcript or summary fetch every 3 seconds matches the heavy budget.
const PROCESS_SPACING_MS = 3_000;
const OAUTH_STATE_GRACE_MS = 3_600_000;

const slotName = v.union(v.literal("live"), v.literal("history"));
type SlotName = typeof slotName.type;
type Slot = typeof syncSlot.type;

const newHolder = () => crypto.randomUUID();

/** Claims a grant's open slots that nobody holds, and starts listing them. */
async function claimSlots(
  ctx: MutationCtx,
  grant: Doc<"fathomGrants">,
  opts: { openLive: boolean },
): Promise<number> {
  const now = Date.now();
  const runs: { slot: SlotName; holder: string; epoch: number }[] = [];
  let live: Slot | undefined;
  let history: Slot | undefined;
  const claim = async (slot: Slot): Promise<Slot> => {
    // A cursor belongs to its query, so only a fresh slot takes new emails.
    const emails = slot.cursor ? slot.emails : await listingEmails(ctx, grant);
    return { ...slot, emails, holder: newHolder(), leaseUntil: now + SLOT_LEASE_MS };
  };
  if (grant.live) {
    if ((grant.live.leaseUntil ?? 0) <= now) live = await claim(grant.live);
  } else if (opts.openLive) {
    live = await claim({
      fromMs: grant.liveWatermark - LIVE_LOOKBACK_MS,
      toMs: now,
      emails: [],
      epoch: 0,
      startedAt: now,
    });
  }
  if (grant.history && (grant.history.leaseUntil ?? 0) <= now)
    history = await claim(grant.history);
  if (live?.emails.length) runs.push({ slot: "live", holder: live.holder!, epoch: live.epoch });
  else live = undefined;
  if (history?.emails.length)
    runs.push({ slot: "history", holder: history.holder!, epoch: history.epoch });
  else history = undefined;
  if (!runs.length) return 0;
  await ctx.db.patch("fathomGrants", grant._id, {
    ...(live ? { live } : {}),
    ...(history ? { history } : {}),
  });
  for (const run of runs)
    await ctx.scheduler.runAfter(0, internal.fathom.closerSync.runPage, {
      grantId: grant._id,
      ...run,
      attempt: 0,
    });
  return runs.length;
}

/**
 * Schedules `process` again for this grant's receipts that are past due and
 * whose job is no longer pending or running. Each retry counts as an attempt.
 */
async function retryStranded(ctx: MutationCtx, grantId: Id<"fathomGrants">): Promise<number> {
  const now = Date.now();
  let retried = 0;
  for (const status of ["pending", "failed"] as const) {
    const due = await ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_grantId_and_status_and_nextAttemptAt", (q) =>
        q
          .eq("grantId", grantId)
          .eq("status", status)
          .gt("nextAttemptAt", 0)
          .lte("nextAttemptAt", now),
      )
      .take(STRANDED_PER_GRANT);
    for (const e of due) {
      if (e.processJobId) {
        const job = await ctx.db.system.get("_scheduled_functions", e.processJobId);
        if (job && (job.state.kind === "pending" || job.state.kind === "inProgress")) {
          await ctx.db.patch("fathomWebhookEvents", e._id, { nextAttemptAt: now + STALE_AFTER_MS });
          continue;
        }
      }
      const attempts = (e.attempts ?? 0) + 1;
      // A failed receipt already has a retry that `fail` allowed (rate limits
      // retry for the receipt's whole life); only one that never got that far
      // is capped by attempts.
      const outOfAttempts = status === "pending" && attempts > MAX_ATTEMPTS;
      if (outOfAttempts || e.receivedAt + RECEIPT_LIFETIME_MS <= now) {
        await ctx.db.patch("fathomWebhookEvents", e._id, {
          status: "failed",
          attempts,
          error: "Processing stopped and won't be retried.",
          nextAttemptAt: undefined,
        });
        continue;
      }
      const delayMs = retried * PROCESS_SPACING_MS;
      const processJobId = await ctx.scheduler.runAfter(delayMs, internal.fathom.ingest.process, {
        eventId: e._id,
      });
      await ctx.db.patch("fathomWebhookEvents", e._id, {
        attempts,
        processJobId,
        nextAttemptAt: now + delayMs + STALE_AFTER_MS,
      });
      retried++;
    }
  }
  return retried;
}

const cursorArg = v.optional(v.union(v.string(), v.null()));

/** The 30-minute cron: pages active grants, then runs housekeeping. */
export const sweep = internalMutation({
  args: { cursor: cursorArg },
  returns: v.null(),
  handler: async (ctx, a) => {
    const page = await ctx.db
      .query("fathomGrants")
      .withIndex("by_state", (q) => q.eq("state", "active"))
      .paginate({ cursor: a.cursor ?? null, numItems: SWEEP_PAGE });
    const now = Date.now();
    let slots = 0,
      retried = 0,
      webhooks = 0,
      disconnected = 0;
    for (const grant of page.page) {
      const connection = await ctx.db.get("fathomCloserConnections", grant.connectionId);
      if (!connection || connection.currentGrantId !== grant._id) {
        await retireGrant(ctx, grant._id);
        continue;
      }
      const user = await ctx.db.get("users", grant.userId);
      const sameTenant = user?.tenantId === grant.tenantId;
      if (!user?.isActive || !sameTenant || user.role !== "closer") {
        await startDisconnect(ctx, connection, {
          reason: user?.isActive && sameTenant ? "role_changed" : "deactivated",
        });
        disconnected++;
        continue;
      }
      if (!(await liveGrant(ctx, grant._id))) continue;
      retried += await retryStranded(ctx, grant._id);
      slots += await claimSlots(ctx, grant, { openLive: true });
      const reservationOpen =
        grant.routeKeyHash !== undefined &&
        !grant.webhookSecretEnc &&
        (grant.routeReservedAt ?? 0) > now - ROUTE_RESERVATION_MS;
      if (!grant.webhookId && !reservationOpen) {
        await ctx.scheduler.runAfter(0, internal.fathom.closerSync.ensureWebhook, {
          grantId: grant._id,
        });
        webhooks++;
      }
    }
    if (!page.isDone)
      await ctx.scheduler.runAfter(0, internal.fathom.closerSync.sweep, {
        cursor: page.continueCursor,
      });
    else await ctx.scheduler.runAfter(0, internal.fathom.closerSync.housekeeping, {});
    log.info("fathom.sync.sweep", {
      grants: page.page.length,
      slots,
      retried,
      webhooks,
      disconnected,
      continued: !page.isDone,
    });
    return null;
  },
});

/**
 * Cleans up retired grants that are due (the cleanup lease keeps a running
 * one alone), finishes disconnects whose cleanup is already done, and deletes
 * sign-in attempts an hour after they expired.
 */
export const housekeeping = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const due = await ctx.db
      .query("fathomGrants")
      .withIndex("by_cleanupDueAt", (q) => q.gt("cleanupDueAt", 0).lte("cleanupDueAt", now))
      .take(25);
    let cleanups = 0;
    for (const grant of due) {
      if (grant.state !== "retired" || grant.cleanupDoneAt !== undefined) continue;
      if ((grant.cleanupLeaseUntil ?? 0) > now) continue;
      const connection = await ctx.db.get("fathomCloserConnections", grant.connectionId);
      const finishing =
        connection?.status === "disconnecting" && connection.currentGrantId === grant._id;
      await ctx.scheduler.runAfter(0, internal.fathom.closerSync.cleanupGrant, {
        grantId: grant._id,
        ...(finishing
          ? { finishConnectionId: connection._id, finishRevision: connection.revision }
          : {}),
      });
      cleanups++;
    }
    const disconnecting = await ctx.db
      .query("fathomCloserConnections")
      .withIndex("by_status", (q) => q.eq("status", "disconnecting"))
      .take(25);
    let finished = 0;
    for (const connection of disconnecting) {
      const grant = connection.currentGrantId
        ? await ctx.db.get("fathomGrants", connection.currentGrantId)
        : null;
      if (grant && grant.cleanupDoneAt === undefined) continue;
      await ctx.db.patch("fathomCloserConnections", connection._id, {
        status: "disconnected",
        currentGrantId: undefined,
        disconnectedAt: now,
        statusChangedAt: now,
      });
      finished++;
    }
    const expired = await ctx.db
      .query("fathomOAuthStates")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now - OAUTH_STATE_GRACE_MS))
      .take(100);
    for (const attempt of expired) await ctx.db.delete("fathomOAuthStates", attempt._id);
    log.info("fathom.sync.housekeeping", {
      cleanups,
      finished,
      prunedAttempts: expired.length,
    });
    return null;
  },
});

/** Starts a grant's history import right after connect or an approval. */
export const kickGrant = internalMutation({
  args: { grantId: v.id("fathomGrants") },
  returns: v.null(),
  handler: async (ctx, a) => {
    const live = await liveGrant(ctx, a.grantId);
    if (live) await claimSlots(ctx, live.grant, { openLive: false });
    return null;
  },
});

export const slotState = internalQuery({
  args: { grantId: v.id("fathomGrants"), slot: slotName },
  returns: v.union(
    v.null(),
    v.object({
      tenantId: v.id("tenants"),
      listActionItems: v.boolean(),
      slot: syncSlot,
    }),
  ),
  handler: async (ctx, a) => {
    const live = await liveGrant(ctx, a.grantId);
    const slot = live?.grant[a.slot];
    if (!live || !slot) return null;
    return {
      tenantId: live.grant.tenantId,
      listActionItems: live.grant.listActionItems ?? true,
      slot,
    };
  },
});

/** Which of a page's recordings have neither a stored recording nor a receipt. */
export const unseen = internalQuery({
  args: {
    tenantId: v.id("tenants"),
    items: v.array(v.object({ recordingId: v.number(), webhookMessageId: v.string() })),
  },
  returns: v.array(v.number()),
  handler: async (ctx, a) => {
    const fresh: number[] = [];
    for (const item of a.items) {
      const stored = await ctx.db
        .query("callRecordings")
        .withIndex("by_tenantId_and_fathomRecordingId", (q) =>
          q.eq("tenantId", a.tenantId).eq("fathomRecordingId", item.recordingId),
        )
        .first();
      if (stored) continue;
      const receipt = await ctx.db
        .query("fathomWebhookEvents")
        .withIndex("by_tenantId_and_webhookMessageId", (q) =>
          q.eq("tenantId", a.tenantId).eq("webhookMessageId", item.webhookMessageId),
        )
        .first();
      if (!receipt) fresh.push(item.recordingId);
    }
    return fresh;
  },
});

/** The slot as this worker holds it, or null if it lost the slot. */
async function heldSlot(
  ctx: MutationCtx,
  a: { grantId: Id<"fathomGrants">; slot: SlotName; holder: string; epoch: number },
) {
  const live = await liveGrant(ctx, a.grantId);
  const slot = live?.grant[a.slot];
  if (!live || !slot || slot.holder !== a.holder || slot.epoch !== a.epoch) return null;
  return { ...live, slot };
}

const slotRef = {
  grantId: v.id("fathomGrants"),
  slot: slotName,
  holder: v.string(),
  epoch: v.number(),
};

/**
 * Saves one listed page: its new receipts and the next cursor, or closes the
 * slot after its last page. False, with nothing written, if the worker lost
 * the slot or the page was already saved; the caller deletes its files.
 */
export const checkpointPage = internalMutation({
  args: {
    ...slotRef,
    expectedCursor: v.union(v.string(), v.null()),
    nextCursor: v.union(v.string(), v.null()),
    items: v.array(
      v.object({ webhookMessageId: v.string(), payloadStorageId: v.id("_storage") }),
    ),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const held = await heldSlot(ctx, a);
    if (!held || (held.slot.cursor ?? null) !== a.expectedCursor) return false;
    const { grant, connection, slot } = held;
    let queued = 0;
    for (const item of a.items) {
      const inserted = await insertReceipt(ctx, {
        grant,
        webhookMessageId: item.webhookMessageId,
        payloadStorageId: item.payloadStorageId,
        delayMs: queued * PROCESS_SPACING_MS,
      });
      if (inserted) queued++;
      else await ctx.storage.delete(item.payloadStorageId);
    }
    const now = Date.now();
    if (a.nextCursor) {
      const next = { ...slot, cursor: a.nextCursor, leaseUntil: now + SLOT_LEASE_MS };
      await ctx.db.patch("fathomGrants", grant._id, a.slot === "live" ? { live: next } : { history: next });
    } else {
      await ctx.db.patch(
        "fathomGrants",
        grant._id,
        a.slot === "live"
          ? { live: undefined, liveWatermark: Math.max(grant.liveWatermark, slot.toMs) }
          : { history: undefined, historyDoneAt: now },
      );
      await ctx.db.patch("fathomCloserConnections", connection._id, {
        lastSyncedAt: now,
        ...(connection.lastErrorCode?.startsWith("sync_") ? { lastErrorCode: undefined } : {}),
      });
    }
    return true;
  },
});

/**
 * Fathom refused a list request: restart the slot at page one, also without
 * `include_action_items` when `dropActionItems` (the cursor wasn't the cause).
 */
export const restartSlot = internalMutation({
  args: { ...slotRef, dropActionItems: v.boolean() },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const held = await heldSlot(ctx, a);
    if (!held) return false;
    const restarted = { ...held.slot, cursor: undefined, leaseUntil: Date.now() + SLOT_LEASE_MS };
    await ctx.db.patch("fathomGrants", held.grant._id, {
      ...(a.dropActionItems ? { listActionItems: false } : {}),
      ...(a.slot === "live" ? { live: restarted } : { history: restarted }),
    });
    log.info("fathom.sync.restarted", { grantId: held.grant._id, dropActionItems: a.dropActionItems });
    return true;
  },
});

/** Lets go of a slot, keeping its cursor for the next sweep to resume from. */
export const releaseSlot = internalMutation({
  args: { ...slotRef, errorCode: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    const slot = grant?.[a.slot];
    if (!grant || !slot || slot.holder !== a.holder) return null;
    const released = { ...slot, holder: undefined, leaseUntil: undefined };
    await ctx.db.patch("fathomGrants", grant._id, a.slot === "live" ? { live: released } : { history: released });
    if (a.errorCode) {
      const connection = await ctx.db.get("fathomCloserConnections", grant.connectionId);
      if (connection?.currentGrantId === grant._id && connection.status === "active")
        await ctx.db.patch("fathomCloserConnections", connection._id, {
          lastErrorCode: a.errorCode,
        });
    }
    return null;
  },
});

// List meetings: https://developers.fathom.ai/api-reference/meetings/list-meetings
// OAuth apps can't include transcripts or summaries in a list; ingest fetches them.
const listPage = z.object({
  items: z
    .array(
      z
        .object({
          recording_id: z.number().int(),
          // Passthrough keeps the recorder's name in the stored payload.
          recorded_by: z.object({ email: z.string() }).passthrough(),
        })
        .passthrough(),
    )
    .max(200),
  next_cursor: z.string().nullish(),
});

const receiptKey = (
  a: { grantId: Id<"fathomGrants">; slot: SlotName; epoch: number },
  recordingId: number,
) =>
  a.slot === "live"
    ? `sync:${a.grantId}:${recordingId}`
    : `hist:${a.grantId}:${a.epoch}:${recordingId}`;

/** Lists one page of a slot and saves it. Schedules the next page. */
export const runPage = internalAction({
  // `restarted` marks a slot already restarted at page one after a refusal.
  args: { ...slotRef, attempt: v.number(), restarted: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, a) => {
    const state = await ctx.runQuery(internal.fathom.closerSync.slotState, {
      grantId: a.grantId,
      slot: a.slot,
    });
    if (!state || state.slot.holder !== a.holder || state.slot.epoch !== a.epoch) return null;
    const slot = state.slot;
    const ref = { grantId: a.grantId, slot: a.slot, holder: a.holder, epoch: a.epoch };
    let stored: { webhookMessageId: string; payloadStorageId: Id<"_storage"> }[] = [];
    let handedOff = false;
    try {
      const params = new URLSearchParams({
        created_after: new Date(slot.fromMs).toISOString(),
        created_before: new Date(slot.toMs).toISOString(),
      });
      if (state.listActionItems) params.set("include_action_items", "true");
      for (const email of slot.emails) params.append("recorded_by[]", email);
      if (slot.cursor) params.set("cursor", slot.cursor);
      const response = await grantFetch(ctx, a.grantId, `/meetings?${params}`, {}, {
        allowed: [400, 422],
      });
      if (response.status === 400 || response.status === 422) {
        await response.body?.cancel();
        // A page cursor can go stale: start over at page one first. If page
        // one is refused too, drop action items, then give up for this sweep.
        const dropActionItems = !slot.cursor && state.listActionItems;
        if ((slot.cursor && !a.restarted) || dropActionItems) {
          if (await ctx.runMutation(internal.fathom.closerSync.restartSlot, { ...ref, dropActionItems }))
            await ctx.scheduler.runAfter(0, internal.fathom.closerSync.runPage, {
              ...a,
              attempt: 0,
              restarted: !dropActionItems,
            });
          return null;
        }
        throw new FathomRequestRejected(response.status);
      }
      const page = listPage.parse(await response.json());
      // Only the closer's own recordings, even if Fathom ignored the filter.
      const wanted = new Set(slot.emails);
      const own = page.items.filter((item) =>
        wanted.has(normalizeRecorderEmail(item.recorded_by.email)),
      );
      const fresh = new Set(
        own.length
          ? await ctx.runQuery(internal.fathom.closerSync.unseen, {
              tenantId: state.tenantId,
              items: own.map((item) => ({
                recordingId: item.recording_id,
                webhookMessageId: receiptKey(a, item.recording_id),
              })),
            })
          : [],
      );
      for (const item of own) {
        if (!fresh.has(item.recording_id)) continue;
        stored.push({
          webhookMessageId: receiptKey(a, item.recording_id),
          payloadStorageId: await ctx.storage.store(
            new Blob([JSON.stringify(item)], { type: "application/json" }),
          ),
        });
      }
      const saved = await ctx.runMutation(internal.fathom.closerSync.checkpointPage, {
        ...ref,
        expectedCursor: slot.cursor ?? null,
        nextCursor: page.next_cursor ?? null,
        items: stored,
      });
      handedOff = saved;
      if (!saved) {
        for (const item of stored) await ctx.storage.delete(item.payloadStorageId);
        stored = [];
        return null;
      }
      if (page.next_cursor)
        await ctx.scheduler.runAfter(PAGE_SPACING_MS, internal.fathom.closerSync.runPage, {
          ...a,
          attempt: 0,
        });
    } catch (error) {
      if (!handedOff)
        for (const item of stored)
          await ctx.storage.delete(item.payloadStorageId).catch(() => undefined);
      if (error instanceof FathomAuthLost) {
        // The connection already shows Reconnect, or the grant was retired.
        await ctx.runMutation(internal.fathom.closerSync.releaseSlot, ref);
        return null;
      }
      if (error instanceof FathomRetry && a.attempt < MAX_PAGE_ATTEMPTS) {
        await ctx.scheduler.runAfter(error.delayMs, internal.fathom.closerSync.runPage, {
          ...a,
          attempt: a.attempt + 1,
        });
        return null;
      }
      reportError(
        "fathom.sync.failed",
        new Error(
          error instanceof FathomRetry || error instanceof FathomRequestRejected
            ? error.message
            : "Fathom sync page failed",
        ),
        { tenantId: state.tenantId, grantId: a.grantId, slot: a.slot, integration: "fathom" },
      );
      await ctx.runMutation(internal.fathom.closerSync.releaseSlot, {
        ...ref,
        errorCode:
          error instanceof FathomRequestRejected ? `sync_http_${error.status}` : "sync_failed",
      });
    }
    return null;
  },
});

/** Registers a grant's webhook if it has none; the sweep calls it again if this fails. */
export const ensureWebhook = internalAction({
  args: { grantId: v.id("fathomGrants") },
  returns: v.null(),
  handler: async (ctx, a) => {
    try {
      await registerGrantWebhook(ctx, a.grantId);
    } catch (error) {
      reportError(
        "fathom.webhook.register_failed",
        new Error(
          error instanceof FathomRetry ||
            error instanceof FathomRequestRejected ||
            error instanceof FathomAuthLost
            ? error.message
            : "Fathom webhook registration failed",
        ),
        { grantId: a.grantId, integration: "fathom", severity: "warning" },
      );
    }
    return null;
  },
});

/**
 * Cleans up a retired grant: deletes its webhook with its own token (no
 * revoke), then erases its tokens and webhook secret, and finishes the
 * disconnect that retired it if nothing moved the connection on since. If the
 * token no longer works, or eight attempts failed, it erases anyway and logs
 * the orphaned webhook; its route already answers 404.
 */
export const cleanupGrant = internalAction({
  args: {
    grantId: v.id("fathomGrants"),
    finishConnectionId: v.optional(v.id("fathomCloserConnections")),
    finishRevision: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const claim = await ctx.runMutation(internal.fathom.grants.claimCleanup, {
      grantId: a.grantId,
    });
    if (!claim) return null;
    if (claim.status === "wait") {
      // A webhook registration is in flight; it deletes its own webhook if it lost.
      await ctx.scheduler.runAfter(claim.retryAfterMs, internal.fathom.closerSync.cleanupGrant, a);
      return null;
    }
    try {
      if (claim.webhookId && claim.hasTokens)
        await deleteGrantWebhook(ctx, a.grantId, claim.webhookId);
      else if (claim.webhookId) log.warn("fathom.grant.webhook_orphaned", { grantId: a.grantId });
    } catch (error) {
      if (error instanceof FathomAuthLost || error instanceof FathomRequestRejected) {
        // The token no longer works, or Fathom definitively refused: erase
        // anyway. The webhook's route already answers 404.
        log.warn("fathom.grant.webhook_orphaned", {
          grantId: a.grantId,
          ...(error instanceof FathomRequestRejected ? { status: error.status } : {}),
        });
      } else {
        // A wait that never reached Fathom (pacing, missing app settings)
        // doesn't use up an attempt; Retry-After sets the earliest retry.
        const reachedFathom = !(error instanceof FathomRetry) || error.status !== undefined;
        if (reachedFathom)
          reportError(
            "fathom.grant.cleanup_failed",
            new Error(error instanceof FathomRetry ? error.message : "Fathom grant cleanup failed"),
            { grantId: a.grantId, integration: "fathom", severity: "warning" },
          );
        const verdict = await ctx.runMutation(internal.fathom.grants.cleanupFailed, {
          ...a,
          ...(error instanceof FathomRetry ? { retryAfterMs: error.delayMs } : {}),
          countAttempt: reachedFathom,
        });
        if (verdict.status === "retry") {
          await ctx.scheduler.runAfter(verdict.delayMs, internal.fathom.closerSync.cleanupGrant, a);
          return null;
        }
      }
    }
    await ctx.runMutation(internal.fathom.grants.finishCleanup, a);
    return null;
  },
});
