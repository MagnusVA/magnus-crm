import { v } from "convex/values";
import { action, internalMutation } from "../_generated/server";
import { internal } from "../_generated/api";
import { requireTenantUserFromAction } from "../requireTenantUserFromAction";
import { rejectRequest } from "../lib/observability/errors";
import { log, reportError } from "../lib/observability/log";
import {
  openSecret,
  randomToken,
  sealSecret,
  sha256Base64Url,
  sha256Hex,
} from "../lib/secretBox";
import {
  FATHOM_AUTHORIZE_URL,
  FATHOM_SCOPE,
  fathomOAuthConfig,
  grantAad,
  stateAad,
} from "./config";
import { exchangeAuthorizationCode, FathomAuthLost, fathomLimiter, registerGrantWebhook } from "./tokens";
import { historyWindowStart, retireGrant, withPreviousEmail } from "./grantLifecycle";
import { normalizeRecorderEmail } from "./ownership";

/**
 * Connect Fathom from Profile (docs/reviews/fathom-closer-oauth.html,
 * "Connect flow"). Next.js routes call these with the signed-in closer's
 * token: /api/fathom/start calls `start`, /callback/fathom calls `complete`.
 *
 * A sign-in attempt is stored as hashes only, lasts ten minutes, is used
 * once, and is bound to the tenant, the user, a browser nonce cookie and the
 * connection's revision, so an admin's disconnect mid-flow wins.
 */
const ATTEMPT_MS = 10 * 60_000;

export const beginAttempt = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    stateHash: v.string(),
    nonceHash: v.string(),
    redirectUri: v.string(),
    pkceVerifierEnc: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const user = await ctx.db.get("users", a.userId);
    const tenant = await ctx.db.get("tenants", a.tenantId);
    if (!tenant || !user?.isActive || user.tenantId !== a.tenantId || user.role !== "closer")
      throw rejectRequest("fathom.not_allowed", "Only closers can connect Fathom.");
    if (tenant.status === "suspended")
      throw rejectRequest("fathom.not_allowed", "This workspace is suspended.");
    let connection = await ctx.db
      .query("fathomCloserConnections")
      .withIndex("by_tenantId_and_userId", (q) =>
        q.eq("tenantId", a.tenantId).eq("userId", a.userId),
      )
      .unique();
    if (connection?.status === "disconnecting")
      throw rejectRequest(
        "fathom.disconnecting",
        "Fathom is still disconnecting. Try again in a minute.",
      );
    if (!connection) {
      const id = await ctx.db.insert("fathomCloserConnections", {
        tenantId: a.tenantId,
        userId: a.userId,
        status: "disconnected",
        revision: 0,
      });
      connection = (await ctx.db.get("fathomCloserConnections", id))!;
    }
    await ctx.db.insert("fathomOAuthStates", {
      tenantId: a.tenantId,
      userId: a.userId,
      connectionId: connection._id,
      connectionRevision: connection.revision,
      stateHash: a.stateHash,
      nonceHash: a.nonceHash,
      redirectUri: a.redirectUri,
      ...(a.pkceVerifierEnc ? { pkceVerifierEnc: a.pkceVerifierEnc } : {}),
      expiresAt: Date.now() + ATTEMPT_MS,
    });
    return null;
  },
});

/** Starts a sign-in. Returns Fathom's authorize URL and the browser nonce. */
export const start = action({
  args: {},
  returns: v.object({ authorizeUrl: v.string(), nonce: v.string() }),
  handler: async (ctx) => {
    const actor = await requireTenantUserFromAction(ctx, ["closer"]);
    const config = fathomOAuthConfig();
    if (!config) throw rejectRequest("fathom.not_configured", "Fathom isn't set up yet.");
    const allowed = await fathomLimiter.limit(ctx, "fathomConnectStart", { key: actor.userId });
    if (!allowed.ok)
      throw rejectRequest(
        "fathom.too_many_attempts",
        "Too many Fathom sign-ins. Wait a few minutes, then connect again.",
      );
    const state = randomToken(32);
    const nonce = randomToken(32);
    const stateHash = await sha256Hex(state);
    const verifier = config.pkce ? randomToken(48) : undefined;
    await ctx.runMutation(internal.fathom.closerOAuth.beginAttempt, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      stateHash,
      nonceHash: await sha256Hex(nonce),
      redirectUri: config.redirectUri,
      ...(verifier
        ? {
            pkceVerifierEnc: await sealSecret(
              config.tokenKey,
              verifier,
              stateAad(actor.tenantId, stateHash),
            ),
          }
        : {}),
    });
    const url = new URL(FATHOM_AUTHORIZE_URL);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", FATHOM_SCOPE);
    url.searchParams.set("state", state);
    if (verifier) {
      url.searchParams.set("code_challenge", await sha256Base64Url(verifier));
      url.searchParams.set("code_challenge_method", "S256");
    }
    log.info("fathom.oauth.started", { tenantId: actor.tenantId, userId: actor.userId });
    return { authorizeUrl: url.toString(), nonce };
  },
});

/**
 * Uses an attempt once. It must exist, be unused and unexpired, match the
 * browser's nonce and belong to the signed-in user. A mismatch doesn't spend
 * the attempt, so the person it belongs to can still finish.
 */
export const consumeAttempt = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    stateHash: v.string(),
    nonceHash: v.string(),
  },
  returns: v.object({
    connectionId: v.id("fathomCloserConnections"),
    connectionRevision: v.number(),
    redirectUri: v.string(),
    pkceVerifierEnc: v.optional(v.string()),
  }),
  handler: async (ctx, a) => {
    const attempt = await ctx.db
      .query("fathomOAuthStates")
      .withIndex("by_stateHash", (q) => q.eq("stateHash", a.stateHash))
      .unique();
    if (!attempt || attempt.consumedAt !== undefined || attempt.expiresAt <= Date.now())
      throw rejectRequest("fathom.oauth_expired", "That link expired. Click Connect again.");
    if (attempt.tenantId !== a.tenantId || attempt.userId !== a.userId)
      throw rejectRequest(
        "fathom.oauth_wrong_user",
        "This Fathom sign-in was started by someone else.",
      );
    if (attempt.nonceHash !== a.nonceHash)
      throw rejectRequest("fathom.oauth_expired", "That link expired. Click Connect again.");
    await ctx.db.patch("fathomOAuthStates", attempt._id, {
      consumedAt: Date.now(),
      pkceVerifierEnc: undefined,
    });
    return {
      connectionId: attempt.connectionId,
      connectionRevision: attempt.connectionRevision,
      redirectUri: attempt.redirectUri,
      ...(attempt.pkceVerifierEnc ? { pkceVerifierEnc: attempt.pkceVerifierEnc } : {}),
    };
  },
});

/**
 * Activates a new grant with one compare-and-set: the connection's revision
 * is the one the sign-in started from, no disconnect is running, and the user
 * is still an active closer. Otherwise nothing is written.
 */
export const activateGrant = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    connectionId: v.id("fathomCloserConnections"),
    expectedRevision: v.number(),
    grantKey: v.string(),
    accessTokenEnc: v.string(),
    refreshTokenEnc: v.string(),
    accessExpiresAt: v.number(),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), grantId: v.id("fathomGrants") }),
    v.object({ ok: v.literal(false), reason: v.string() }),
  ),
  handler: async (ctx, a) => {
    const [connection, user, tenant] = await Promise.all([
      ctx.db.get("fathomCloserConnections", a.connectionId),
      ctx.db.get("users", a.userId),
      ctx.db.get("tenants", a.tenantId),
    ]);
    if (
      !connection ||
      connection.tenantId !== a.tenantId ||
      connection.userId !== a.userId ||
      connection.revision !== a.expectedRevision ||
      connection.status === "disconnecting"
    )
      return { ok: false as const, reason: "revision_changed" };
    if (
      !tenant ||
      tenant.status === "suspended" ||
      !user?.isActive ||
      user.tenantId !== a.tenantId ||
      user.role !== "closer"
    )
      return { ok: false as const, reason: "not_allowed" };
    const now = Date.now();
    const magnusEmail = normalizeRecorderEmail(user.email);
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId: a.tenantId,
      connectionId: connection._id,
      userId: a.userId,
      grantKey: a.grantKey,
      state: "active",
      accessTokenEnc: a.accessTokenEnc,
      refreshTokenEnc: a.refreshTokenEnc,
      accessExpiresAt: a.accessExpiresAt,
      tokenVersion: 1,
      lastAuthOkAt: now,
      liveWatermark: now,
      historyEpoch: 1,
      history: {
        fromMs: historyWindowStart(now),
        toMs: now,
        emails: magnusEmail ? [magnusEmail] : [],
        epoch: 1,
        startedAt: now,
      },
    });
    if (connection.currentGrantId) await retireGrant(ctx, connection.currentGrantId);
    await ctx.db.patch("fathomCloserConnections", connection._id, {
      status: "active",
      revision: connection.revision + 1,
      currentGrantId: grantId,
      connectedAt: now,
      statusChangedAt: now,
      previousAccountEmails: withPreviousEmail(
        connection.previousAccountEmails,
        connection.accountEmail,
      ),
      accountEmail: undefined,
      lastErrorCode: undefined,
      // The new grant hasn't synced yet; health counts from connectedAt.
      lastSyncedAt: undefined,
      disconnectReason: undefined,
      disconnectedAt: undefined,
      disconnectedByUserId: undefined,
    });
    await ctx.scheduler.runAfter(0, internal.fathom.closerSync.kickGrant, { grantId });
    return { ok: true as const, grantId };
  },
});

/**
 * Finishes a sign-in: uses the attempt, trades the code for tokens, activates
 * the grant and registers its webhook. A failed webhook registration doesn't
 * fail the connect; the sweep retries it and the sync covers the gap.
 */
export const complete = action({
  args: { code: v.string(), state: v.string(), nonce: v.string() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const actor = await requireTenantUserFromAction(ctx, ["closer"]);
    const config = fathomOAuthConfig();
    if (!config) throw rejectRequest("fathom.not_configured", "Fathom isn't set up yet.");
    if (a.code.length > 2048 || a.state.length > 256 || a.nonce.length > 256)
      throw rejectRequest("fathom.oauth_expired", "That link expired. Click Connect again.");
    const stateHash = await sha256Hex(a.state);
    const attempt = await ctx.runMutation(internal.fathom.closerOAuth.consumeAttempt, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      stateHash,
      nonceHash: await sha256Hex(a.nonce),
    });
    let tokens;
    try {
      tokens = await exchangeAuthorizationCode(ctx, config, {
        code: a.code,
        redirectUri: attempt.redirectUri,
        ...(attempt.pkceVerifierEnc
          ? {
              codeVerifier: await openSecret(
                config.tokenKey,
                attempt.pkceVerifierEnc,
                stateAad(actor.tenantId, stateHash),
              ),
            }
          : {}),
      });
    } catch (error) {
      reportError(
        "fathom.oauth.exchange_failed",
        new Error(error instanceof FathomAuthLost ? error.message : "Fathom code exchange failed"),
        { tenantId: actor.tenantId, integration: "fathom", severity: "warning" },
      );
      throw rejectRequest("fathom.oauth_failed", "Fathom didn't finish connecting. Try again.");
    }
    const grantKey = randomToken(16);
    const activated = await ctx.runMutation(internal.fathom.closerOAuth.activateGrant, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      connectionId: attempt.connectionId,
      expectedRevision: attempt.connectionRevision,
      grantKey,
      accessTokenEnc: await sealSecret(
        config.tokenKey,
        tokens.accessToken,
        grantAad(actor.tenantId, grantKey, "access"),
      ),
      refreshTokenEnc: await sealSecret(
        config.tokenKey,
        tokens.refreshToken,
        grantAad(actor.tenantId, grantKey, "refresh"),
      ),
      accessExpiresAt: tokens.expiresAt,
    });
    if (!activated.ok) {
      // Nothing was stored; the new tokens are dropped. Revoke isn't called:
      // its scope across grants is unverified.
      log.warn("fathom.oauth.activation_refused", {
        tenantId: actor.tenantId,
        reason: activated.reason,
      });
      throw rejectRequest("fathom.oauth_expired", "That link expired. Click Connect again.");
    }
    try {
      await registerGrantWebhook(ctx, activated.grantId);
    } catch (error) {
      reportError(
        "fathom.webhook.register_failed",
        new Error(error instanceof Error ? error.message : "Fathom webhook registration failed"),
        { tenantId: actor.tenantId, grantId: activated.grantId, integration: "fathom", severity: "warning" },
      );
    }
    log.info("fathom.oauth.connected", {
      tenantId: actor.tenantId,
      userId: actor.userId,
      grantId: activated.grantId,
    });
    return null;
  },
});
