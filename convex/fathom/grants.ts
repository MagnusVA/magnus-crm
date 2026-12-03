import { v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { log } from "../lib/observability/log";
import { reopenedHistory } from "./grantLifecycle";
import { listingEmails } from "./ownership";

/**
 * A grant's server-side state: tokens (sealed), the refresh lease, the
 * webhook route and cleanup. Only actions in this folder call these.
 *
 * Fathom rotates the refresh token on every use, so only one refresh per
 * grant may be in flight: the lease serializes them, `tokenVersion` decides
 * whose result is kept, and `dispatchedAt` marks a request that may have
 * reached Fathom. An unclear outcome is never resent; the closer reconnects.
 */
const REFRESH_LEASE_MS = 60_000;
// Holds the lease after a token-endpoint 429 until its Retry-After.
const RETRY_HOLD = "retry-after";
const ROUTE_RESERVATION_MS = 10 * 60_000;
const CLEANUP_LEASE_MS = 2 * 60_000;
const MAX_CLEANUP_ATTEMPTS = 8;

async function isCurrentGrant(ctx: QueryCtx, grant: Doc<"fathomGrants">) {
  const connection = await ctx.db.get("fathomCloserConnections", grant.connectionId);
  return {
    connection,
    current:
      grant.state === "active" &&
      connection?.currentGrantId === grant._id &&
      connection.status === "active",
  };
}

const tokenStateView = v.object({
  tenantId: v.id("tenants"),
  connectionId: v.id("fathomCloserConnections"),
  userId: v.id("users"),
  grantKey: v.string(),
  state: v.union(v.literal("active"), v.literal("retired")),
  current: v.boolean(),
  accessTokenEnc: v.optional(v.string()),
  refreshTokenEnc: v.optional(v.string()),
  accessExpiresAt: v.optional(v.number()),
  tokenVersion: v.number(),
  authLostAtVersion: v.optional(v.number()),
  lastAuthOkAt: v.optional(v.number()),
  cooldownUntil: v.optional(v.number()),
  heavySlowUntil: v.optional(v.number()),
});
export type TokenState = typeof tokenStateView.type;

export const tokenState = internalQuery({
  args: { grantId: v.id("fathomGrants") },
  returns: v.union(v.null(), tokenStateView),
  handler: async (ctx, { grantId }) => {
    const grant = await ctx.db.get("fathomGrants", grantId);
    if (!grant) return null;
    const { connection, current } = await isCurrentGrant(ctx, grant);
    return {
      tenantId: grant.tenantId,
      connectionId: grant.connectionId,
      userId: grant.userId,
      grantKey: grant.grantKey,
      state: grant.state,
      current,
      accessTokenEnc: grant.accessTokenEnc,
      refreshTokenEnc: grant.refreshTokenEnc,
      accessExpiresAt: grant.accessExpiresAt,
      tokenVersion: grant.tokenVersion,
      authLostAtVersion: grant.authLostAtVersion,
      lastAuthOkAt: grant.lastAuthOkAt,
      cooldownUntil: connection?.cooldownUntil,
      heavySlowUntil: connection?.heavySlowUntil,
    };
  },
});

/**
 * The grant lost Fathom's authorization at its current token version. Only
 * the connection's current, active grant turns the closer to Reconnect.
 */
async function markAuthLost(
  ctx: MutationCtx,
  grant: Doc<"fathomGrants">,
  reason: "invalid_grant" | "unclear" | "unauthorized",
  holder?: string,
) {
  await ctx.db.patch("fathomGrants", grant._id, {
    authLostAtVersion: grant.tokenVersion,
    ...(holder === undefined || grant.refreshLease?.holder === holder
      ? { refreshLease: undefined }
      : {}),
  });
  const { connection, current } = await isCurrentGrant(ctx, grant);
  if (current && connection) {
    await ctx.db.patch("fathomCloserConnections", connection._id, {
      status: "needs_reconnect",
      statusChangedAt: Date.now(),
      lastErrorCode: `auth_${reason}`,
    });
    log.warn("fathom.grant.auth_lost", {
      tenantId: grant.tenantId,
      connectionId: connection._id,
      reason,
    });
  }
}

export const acquireRefreshLease = internalMutation({
  args: { grantId: v.id("fathomGrants"), holder: v.string(), expectedVersion: v.number() },
  returns: v.union(
    v.object({ status: v.literal("peer_refreshed") }),
    v.object({ status: v.literal("gone") }),
    v.object({ status: v.literal("lost") }),
    v.object({ status: v.literal("busy"), until: v.number(), held: v.boolean() }),
    v.object({
      status: v.literal("leased"),
      refreshTokenEnc: v.string(),
      until: v.number(),
    }),
  ),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    if (!grant?.refreshTokenEnc) return { status: "gone" as const };
    if (grant.tokenVersion !== a.expectedVersion) return { status: "peer_refreshed" as const };
    // Fathom spends a refresh token on first use: never send this one again.
    if (grant.authLostAtVersion === grant.tokenVersion) return { status: "lost" as const };
    const now = Date.now();
    const lease = grant.refreshLease;
    if (lease && lease.until > now && lease.holder !== a.holder)
      return { status: "busy" as const, until: lease.until, held: lease.holder === RETRY_HOLD };
    if (lease && lease.until <= now && lease.dispatchedAt !== undefined) {
      // A refresh went out and its worker never reported back: unclear.
      await markAuthLost(ctx, grant, "unclear");
      return { status: "lost" as const };
    }
    const until = now + REFRESH_LEASE_MS;
    await ctx.db.patch("fathomGrants", grant._id, {
      refreshLease: { holder: a.holder, until },
    });
    return { status: "leased" as const, refreshTokenEnc: grant.refreshTokenEnc, until };
  },
});

/**
 * Marks that a refresh request is about to leave, right before the POST,
 * and renews the lease so the request and its save fit inside it. False if
 * the lease was lost.
 */
export const markRefreshDispatched = internalMutation({
  args: { grantId: v.id("fathomGrants"), holder: v.string() },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    const lease = grant?.refreshLease;
    const now = Date.now();
    if (!grant || !lease || lease.holder !== a.holder || lease.until <= now) return false;
    await ctx.db.patch("fathomGrants", grant._id, {
      refreshLease: { holder: lease.holder, until: now + REFRESH_LEASE_MS, dispatchedAt: now },
    });
    return true;
  },
});

/**
 * Lets go of a lease whose refresh never left (the token endpoint's pacing
 * said wait), or that Fathom answered without using the refresh token
 * (`answered`: a 429 or a refused app).
 */
export const releaseRefreshLease = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    holder: v.string(),
    answered: v.optional(v.boolean()),
    // After a 429: no worker refreshes this grant again before then.
    retryAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    const lease = grant?.refreshLease;
    if (grant && lease?.holder === a.holder && (a.answered || lease.dispatchedAt === undefined))
      await ctx.db.patch("fathomGrants", grant._id, {
        refreshLease: a.retryAt === undefined ? undefined : { holder: RETRY_HOLD, until: a.retryAt },
      });
    return null;
  },
});

/**
 * Saves a rotated pair. Only the version that was refreshed may be replaced,
 * and never after cleanup erased the grant's tokens. A late completion at the
 * version that lost authorization undoes that loss.
 */
export const completeRefresh = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    expectedVersion: v.number(),
    accessTokenEnc: v.string(),
    refreshTokenEnc: v.string(),
    accessExpiresAt: v.number(),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    // A retry of a save that already went through.
    if (grant?.tokenVersion === a.expectedVersion + 1 && grant.accessTokenEnc === a.accessTokenEnc)
      return true;
    if (!grant?.refreshTokenEnc || grant.tokenVersion !== a.expectedVersion) return false;
    const now = Date.now();
    const recovered = grant.authLostAtVersion === a.expectedVersion;
    await ctx.db.patch("fathomGrants", grant._id, {
      accessTokenEnc: a.accessTokenEnc,
      refreshTokenEnc: a.refreshTokenEnc,
      accessExpiresAt: a.accessExpiresAt,
      tokenVersion: grant.tokenVersion + 1,
      refreshLease: undefined,
      lastRefreshOkAt: now,
      lastAuthOkAt: now,
      authLostAtVersion: undefined,
    });
    if (recovered && grant.state === "active") {
      const connection = await ctx.db.get("fathomCloserConnections", grant.connectionId);
      if (connection?.currentGrantId === grant._id && connection.status === "needs_reconnect") {
        await ctx.db.patch("fathomCloserConnections", connection._id, {
          status: "active",
          statusChangedAt: now,
          lastErrorCode: undefined,
        });
        // Deliveries were turned away and receipts fenced while paused: list
        // the last 90 days again to bring those recordings back.
        const fresh = (await ctx.db.get("fathomGrants", grant._id))!;
        await ctx.db.patch(
          "fathomGrants",
          grant._id,
          reopenedHistory(fresh, await listingEmails(ctx, fresh), now),
        );
        await ctx.scheduler.runAfter(0, internal.fathom.closerSync.kickGrant, { grantId: grant._id });
      }
    }
    return true;
  },
});

/**
 * A refresh that Fathom refused, or whose outcome is unclear. A peer that
 * already refreshed wins. Otherwise the grant has lost authorization: only
 * the connection's current, active grant may turn the closer to Reconnect.
 */
export const refreshFailed = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    holder: v.string(),
    expectedVersion: v.number(),
    reason: v.union(v.literal("invalid_grant"), v.literal("unclear"), v.literal("unauthorized")),
  },
  returns: v.union(v.literal("peer_refreshed"), v.literal("lost")),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    if (!grant) return "lost";
    if (grant.tokenVersion !== a.expectedVersion) return "peer_refreshed";
    await markAuthLost(ctx, grant, a.reason, a.holder);
    return "lost";
  },
});

/** Records a successful authenticated call, at most every five minutes. */
export const stampAuthOk = internalMutation({
  args: { grantId: v.id("fathomGrants") },
  returns: v.null(),
  handler: async (ctx, { grantId }) => {
    const grant = await ctx.db.get("fathomGrants", grantId);
    if (grant && (grant.lastAuthOkAt ?? 0) < Date.now() - 5 * 60_000)
      await ctx.db.patch("fathomGrants", grant._id, { lastAuthOkAt: Date.now() });
    return null;
  },
});

/** After a 429: wait out Retry-After, and slow heavy calls for ten minutes. */
export const noteRateLimited = internalMutation({
  args: {
    connectionId: v.id("fathomCloserConnections"),
    retryAfterMs: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const connection = await ctx.db.get("fathomCloserConnections", a.connectionId);
    if (!connection) return null;
    const now = Date.now();
    await ctx.db.patch("fathomCloserConnections", connection._id, {
      cooldownUntil: Math.max(connection.cooldownUntil ?? 0, now + a.retryAfterMs),
      heavySlowUntil: now + 10 * 60_000,
    });
    return null;
  },
});

/** The closer's current 429 cooldown and heavy slowdown, read again at dispatch. */
export const pacingState = internalQuery({
  args: { connectionId: v.id("fathomCloserConnections") },
  returns: v.object({
    cooldownUntil: v.optional(v.number()),
    heavySlowUntil: v.optional(v.number()),
  }),
  handler: async (ctx, a) => {
    const connection = await ctx.db.get("fathomCloserConnections", a.connectionId);
    return {
      cooldownUntil: connection?.cooldownUntil,
      heavySlowUntil: connection?.heavySlowUntil,
    };
  },
});

/**
 * Reserves a new webhook route for a grant that has none. While a route is
 * reserved and has no secret, deliveries to it get 503 so Fathom retries.
 */
export const reserveRoute = internalMutation({
  args: { grantId: v.id("fathomGrants"), routeKeyHash: v.string() },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    if (!grant) return false;
    const { current } = await isCurrentGrant(ctx, grant);
    const reservedRecently =
      grant.routeKeyHash !== undefined &&
      !grant.webhookSecretEnc &&
      (grant.routeReservedAt ?? 0) > Date.now() - ROUTE_RESERVATION_MS;
    if (!current || grant.webhookId || reservedRecently) return false;
    await ctx.db.patch("fathomGrants", grant._id, {
      routeKeyHash: a.routeKeyHash,
      routeReservedAt: Date.now(),
      webhookSecretEnc: undefined,
    });
    return true;
  },
});

/**
 * Saves a registered webhook, only on the grant and route it was registered
 * for. False means it lost a race and the caller must delete it in Fathom.
 */
export const saveWebhook = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    routeKeyHash: v.string(),
    webhookId: v.string(),
    webhookSecretEnc: v.string(),
    triggers: v.array(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    if (!grant) return false;
    // A retry of a save that already went through.
    if (grant.webhookId === a.webhookId && grant.routeKeyHash === a.routeKeyHash) return true;
    const { current } = await isCurrentGrant(ctx, grant);
    if (!current || grant.routeKeyHash !== a.routeKeyHash || grant.webhookId) return false;
    await ctx.db.patch("fathomGrants", grant._id, {
      webhookId: a.webhookId,
      webhookSecretEnc: a.webhookSecretEnc,
      webhookTriggers: a.triggers,
    });
    return true;
  },
});

/**
 * Hands a webhook registered for a grant that was retired meanwhile to that
 * grant's cleanup, which deletes it with retries. False for any other grant.
 */
export const parkWebhook = internalMutation({
  args: { grantId: v.id("fathomGrants"), routeKeyHash: v.string(), webhookId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    // Only a retired grant: one waiting for Reconnect can still come back.
    if (
      !grant ||
      grant.state !== "retired" ||
      grant.cleanupDoneAt !== undefined ||
      grant.webhookId ||
      grant.routeKeyHash !== a.routeKeyHash
    )
      return false;
    await ctx.db.patch("fathomGrants", grant._id, { webhookId: a.webhookId });
    return true;
  },
});

/**
 * Clears a route reservation whose registration didn't save, so cleanup can
 * go ahead and the sweep can register again without waiting it out.
 */
export const releaseRoute = internalMutation({
  args: { grantId: v.id("fathomGrants"), routeKeyHash: v.string() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    if (grant && grant.routeKeyHash === a.routeKeyHash && !grant.webhookId)
      await ctx.db.patch("fathomGrants", grant._id, {
        routeKeyHash: undefined,
        routeReservedAt: undefined,
        webhookSecretEnc: undefined,
      });
    return null;
  },
});

export const routeLookup = internalQuery({
  args: { routeKeyHash: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      grantId: v.id("fathomGrants"),
      tenantId: v.id("tenants"),
      grantKey: v.string(),
      current: v.boolean(),
      webhookSecretEnc: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, a) => {
    const grant = await ctx.db
      .query("fathomGrants")
      .withIndex("by_routeKeyHash", (q) => q.eq("routeKeyHash", a.routeKeyHash))
      .first();
    if (!grant) return null;
    const { current } = await isCurrentGrant(ctx, grant);
    return {
      grantId: grant._id,
      tenantId: grant.tenantId,
      grantKey: grant.grantKey,
      current,
      webhookSecretEnc: grant.webhookSecretEnc,
    };
  },
});

/**
 * Claims a retired grant's cleanup for one runner at a time. While a webhook
 * registration is still in flight, cleanup waits for it: erasing the tokens
 * first would leave its new webhook with nothing to delete it.
 */
export const claimCleanup = internalMutation({
  args: { grantId: v.id("fathomGrants") },
  returns: v.union(
    v.null(),
    v.object({ status: v.literal("wait"), retryAfterMs: v.number() }),
    v.object({
      status: v.literal("claimed"),
      webhookId: v.optional(v.string()),
      hasTokens: v.boolean(),
    }),
  ),
  handler: async (ctx, { grantId }) => {
    const grant = await ctx.db.get("fathomGrants", grantId);
    const now = Date.now();
    if (
      !grant ||
      grant.state !== "retired" ||
      grant.cleanupDoneAt !== undefined ||
      (grant.cleanupLeaseUntil ?? 0) > now ||
      // Waiting out a failed attempt's backoff.
      (grant.cleanupDueAt ?? 0) > now
    )
      return null;
    const registering =
      grant.routeKeyHash !== undefined &&
      !grant.webhookId &&
      !grant.webhookSecretEnc &&
      (grant.routeReservedAt ?? 0) > now - ROUTE_RESERVATION_MS;
    if (registering)
      return {
        status: "wait" as const,
        retryAfterMs: Math.min(60_000, (grant.routeReservedAt ?? now) + ROUTE_RESERVATION_MS - now),
      };
    await ctx.db.patch("fathomGrants", grant._id, { cleanupLeaseUntil: now + CLEANUP_LEASE_MS });
    return {
      status: "claimed" as const,
      ...(grant.webhookId ? { webhookId: grant.webhookId } : {}),
      hasTokens: Boolean(grant.refreshTokenEnc),
    };
  },
});

/**
 * Erases a retired grant's tokens and secret, and finishes the disconnect
 * that retired it, but only if no later activation or disconnect moved the
 * connection's revision on.
 */
export const finishCleanup = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    finishConnectionId: v.optional(v.id("fathomCloserConnections")),
    finishRevision: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    if (grant?.state === "retired" && grant.cleanupDoneAt === undefined)
      await ctx.db.patch("fathomGrants", grant._id, {
        accessTokenEnc: undefined,
        refreshTokenEnc: undefined,
        webhookSecretEnc: undefined,
        refreshLease: undefined,
        cleanupDoneAt: Date.now(),
        cleanupDueAt: undefined,
        cleanupLeaseUntil: undefined,
      });
    if (a.finishConnectionId && a.finishRevision !== undefined) {
      const connection = await ctx.db.get("fathomCloserConnections", a.finishConnectionId);
      if (
        connection &&
        connection.status === "disconnecting" &&
        connection.revision === a.finishRevision
      )
        await ctx.db.patch("fathomCloserConnections", connection._id, {
          status: "disconnected",
          currentGrantId: undefined,
          disconnectedAt: Date.now(),
          statusChangedAt: Date.now(),
        });
    }
    return null;
  },
});

/**
 * A cleanup attempt failed: retry with backoff (at least `retryAfterMs`), or
 * give up and erase. A wait that never reached Fathom (`countAttempt: false`)
 * doesn't use up an attempt.
 */
export const cleanupFailed = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    finishConnectionId: v.optional(v.id("fathomCloserConnections")),
    finishRevision: v.optional(v.number()),
    retryAfterMs: v.optional(v.number()),
    countAttempt: v.optional(v.boolean()),
  },
  returns: v.union(
    v.object({ status: v.literal("retry"), delayMs: v.number() }),
    v.object({ status: v.literal("gave_up") }),
  ),
  handler: async (ctx, a) => {
    const grant = await ctx.db.get("fathomGrants", a.grantId);
    if (!grant || grant.cleanupDoneAt !== undefined) return { status: "gave_up" as const };
    const attempts = (grant.cleanupAttempts ?? 0) + (a.countAttempt === false ? 0 : 1);
    if (attempts < MAX_CLEANUP_ATTEMPTS) {
      const delayMs = Math.max(
        a.retryAfterMs ?? 0,
        Math.min(6 * 3_600_000, 60_000 * 2 ** Math.max(1, attempts)),
      );
      await ctx.db.patch("fathomGrants", grant._id, {
        cleanupAttempts: attempts,
        cleanupLeaseUntil: undefined,
        cleanupDueAt: Date.now() + delayMs,
      });
      return { status: "retry" as const, delayMs };
    }
    log.warn("fathom.grant.webhook_orphaned", {
      tenantId: grant.tenantId,
      grantId: grant._id,
    });
    await ctx.db.patch("fathomGrants", grant._id, { cleanupAttempts: attempts });
    return { status: "gave_up" as const };
  },
});

export type GrantId = Id<"fathomGrants">;
