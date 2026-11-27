import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { z } from "zod";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { openSecret, randomToken, sealSecret, sha256Hex } from "../lib/secretBox";
import { timeoutSignal } from "../lib/timeoutSignal";
import { log } from "../lib/observability/log";
import { FATHOM_BASE, FathomRetry } from "./client";
import {
  closerWebhookBase,
  FATHOM_TOKEN_URL,
  fathomOAuthConfig,
  grantAad,
  type FathomOAuthConfig,
} from "./config";
import type { TokenState } from "./grants";

/**
 * Calls to Fathom with one closer's grant. Fathom's limits
 * (https://developers.fathom.ai/api-overview): 60 requests a minute per
 * account or token, 30 heavy (transcript, summary) that can drop to 5, and
 * 60 a minute per app on the token endpoint. Each closer gets their own
 * buckets, shared by all of their grants.
 */
export const fathomLimiter = new RateLimiter(components.rateLimiter, {
  fathomGeneral: { kind: "token bucket", rate: 40, period: MINUTE, capacity: 5 },
  fathomHeavy: { kind: "token bucket", rate: 20, period: MINUTE, capacity: 3 },
  // After a 429 heavy calls slow to one every 12 seconds, with no burst.
  fathomHeavySlow: { kind: "token bucket", rate: 5, period: MINUTE, capacity: 1 },
  fathomToken: { kind: "token bucket", rate: 40, period: MINUTE, capacity: 5 },
});

/** Fathom no longer accepts this grant: the closer has to reconnect. */
export class FathomAuthLost extends Error {
  constructor(public reason: string) {
    super(`Fathom authorization lost (${reason})`);
  }
}

/** A definitive 4xx from Fathom that retrying won't fix. */
export class FathomRequestRejected extends Error {
  constructor(public status: number) {
    super(`Fathom request rejected: HTTP ${status}`);
  }
}

const REFRESH_MARGIN_MS = 5 * 60_000;
const MAX_WAIT_MS = 45_000;

export function requireFathomConfig(): FathomOAuthConfig {
  const config = fathomOAuthConfig();
  if (!config) throw new FathomAuthLost("not_configured");
  return config;
}

async function sleep(ms: number) {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for a reserved rate-limit slot, or hands the wait to the scheduler. */
async function waitForSlot(
  ctx: ActionCtx,
  name: "fathomGeneral" | "fathomHeavy" | "fathomHeavySlow" | "fathomToken",
  key: string,
) {
  const result = await fathomLimiter.limit(ctx, name, { key, reserve: true });
  const wait = result.retryAfter ?? 0;
  if (wait > MAX_WAIT_MS) throw new FathomRetry(wait);
  await sleep(wait);
}

const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});

type TokenOutcome =
  | { kind: "ok"; accessToken: string; refreshToken: string; expiresAt: number }
  | { kind: "invalid_grant" }
  | { kind: "unclear" };

/**
 * POSTs to Fathom's token endpoint (form-encoded, per
 * https://developers.fathom.ai/sdks/oauth). 4xx is definitive; anything that
 * may have reached Fathom without an answer is unclear.
 */
async function postToken(
  ctx: ActionCtx,
  config: FathomOAuthConfig,
  body: Record<string, string>,
  fallbackRefreshToken?: string,
): Promise<TokenOutcome> {
  await waitForSlot(ctx, "fathomToken", "app");
  let response: Response;
  try {
    response = await fetch(FATHOM_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        ...body,
        client_id: config.clientId,
        client_secret: config.clientSecret,
      }),
      signal: timeoutSignal(15_000),
    });
  } catch {
    return { kind: "unclear" };
  }
  log.info("fathom.oauth.token_response", { status: response.status, grantType: body.grant_type });
  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    await response.body?.cancel();
    return { kind: "invalid_grant" };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: "unclear" };
  }
  try {
    const data = tokenResponse.parse(await response.json());
    const refreshToken = data.refresh_token ?? fallbackRefreshToken;
    if (!refreshToken) return { kind: "unclear" };
    return {
      kind: "ok",
      accessToken: data.access_token,
      refreshToken,
      // Fathom documents short-lived access tokens without a fixed length.
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
  } catch {
    return { kind: "unclear" };
  }
}

/** Trades the sign-in code for tokens. Throws on anything but a clean answer. */
export async function exchangeAuthorizationCode(
  ctx: ActionCtx,
  config: FathomOAuthConfig,
  args: { code: string; redirectUri: string; codeVerifier?: string },
) {
  const outcome = await postToken(ctx, config, {
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    ...(args.codeVerifier ? { code_verifier: args.codeVerifier } : {}),
  });
  if (outcome.kind !== "ok") throw new FathomAuthLost(`exchange_${outcome.kind}`);
  return outcome;
}

export type GrantAuth = { token: string; version: number; state: TokenState };

/**
 * The grant's access token, refreshed under the lease when it's near expiry
 * (or when `staleVersion` says Fathom just refused it). A retired grant's
 * token is only for its own cleanup.
 */
export async function grantAccessToken(
  ctx: ActionCtx,
  grantId: Id<"fathomGrants">,
  opts: { allowRetired?: boolean; staleVersion?: number } = {},
): Promise<GrantAuth> {
  const config = requireFathomConfig();
  let staleVersion = opts.staleVersion;
  const holder = randomToken(12);
  for (let round = 0; round < 10; round++) {
    const state = await ctx.runQuery(internal.fathom.grants.tokenState, { grantId });
    if (!state?.accessTokenEnc || !state.refreshTokenEnc) throw new FathomAuthLost("gone");
    if (state.state !== "active" && !opts.allowRetired) throw new FathomAuthLost("retired");
    const fresh = (state.accessExpiresAt ?? 0) - Date.now() > REFRESH_MARGIN_MS;
    if (fresh && staleVersion !== state.tokenVersion) {
      const token = await openSecret(
        config.tokenKey,
        state.accessTokenEnc,
        grantAad(state.tenantId, state.grantKey, "access"),
      );
      return { token, version: state.tokenVersion, state };
    }
    const lease = await ctx.runMutation(internal.fathom.grants.acquireRefreshLease, {
      grantId,
      holder,
      expectedVersion: state.tokenVersion,
    });
    if (lease.status === "peer_refreshed") {
      staleVersion = undefined;
      continue;
    }
    if (lease.status === "gone") throw new FathomAuthLost("gone");
    if (lease.status === "lost") throw new FathomAuthLost("unclear");
    if (lease.status === "busy") {
      const wait = Math.min(1500, lease.until - Date.now());
      if (round >= 8) throw new FathomRetry(Math.max(15_000, lease.until - Date.now()));
      await sleep(wait);
      continue;
    }
    const refreshToken = await openSecret(
      config.tokenKey,
      lease.refreshTokenEnc,
      grantAad(state.tenantId, state.grantKey, "refresh"),
    );
    if (!(await ctx.runMutation(internal.fathom.grants.markRefreshDispatched, { grantId, holder })))
      continue;
    const outcome = await postToken(
      ctx,
      config,
      { grant_type: "refresh_token", refresh_token: refreshToken },
      refreshToken,
    );
    if (outcome.kind === "ok") {
      const [accessTokenEnc, refreshTokenEnc] = await Promise.all([
        sealSecret(config.tokenKey, outcome.accessToken, grantAad(state.tenantId, state.grantKey, "access")),
        sealSecret(config.tokenKey, outcome.refreshToken, grantAad(state.tenantId, state.grantKey, "refresh")),
      ]);
      // The pair is already spent at Fathom, so keep trying to save it.
      let saved = false;
      for (let attempt = 0; attempt < 3 && !saved; attempt++) {
        try {
          saved = await ctx.runMutation(internal.fathom.grants.completeRefresh, {
            grantId,
            expectedVersion: state.tokenVersion,
            accessTokenEnc,
            refreshTokenEnc,
            accessExpiresAt: outcome.expiresAt,
          });
          if (!saved) break;
        } catch (error) {
          if (attempt === 2) throw error;
          await sleep(500 * (attempt + 1));
        }
      }
      if (!saved) throw new FathomAuthLost("superseded");
      return {
        token: outcome.accessToken,
        version: state.tokenVersion + 1,
        state: { ...state, tokenVersion: state.tokenVersion + 1 },
      };
    }
    const verdict = await ctx.runMutation(internal.fathom.grants.refreshFailed, {
      grantId,
      holder,
      expectedVersion: state.tokenVersion,
      reason: outcome.kind,
    });
    if (verdict === "peer_refreshed") {
      staleVersion = undefined;
      continue;
    }
    throw new FathomAuthLost(outcome.kind);
  }
  throw new FathomRetry(60_000);
}

/** Waits out a 429 cooldown and the closer's rate-limit buckets. */
async function pace(ctx: ActionCtx, state: TokenState, heavy: boolean) {
  const cooldown = (state.cooldownUntil ?? 0) - Date.now();
  if (cooldown > MAX_WAIT_MS) throw new FathomRetry(cooldown);
  await sleep(cooldown);
  const key = state.connectionId;
  await waitForSlot(ctx, "fathomGeneral", key);
  if (heavy) {
    await waitForSlot(ctx, "fathomHeavy", key);
    if ((state.heavySlowUntil ?? 0) > Date.now()) await waitForSlot(ctx, "fathomHeavySlow", key);
  }
}

/**
 * One authenticated request with a grant. A 401 gets one refresh and one
 * retry; a second 401 turns the closer to Reconnect. 429 and 5xx become a
 * FathomRetry for the caller to reschedule; other 4xx are FathomRequestRejected
 * unless listed in `allowed`.
 */
export async function grantFetch(
  ctx: ActionCtx,
  grantId: Id<"fathomGrants">,
  path: string,
  init: RequestInit = {},
  opts: { heavy?: boolean; allowed?: number[]; allowRetired?: boolean } = {},
): Promise<Response> {
  let auth = await grantAccessToken(ctx, grantId, { allowRetired: opts.allowRetired });
  const send = async (token: string) => {
    await pace(ctx, auth.state, opts.heavy ?? false);
    try {
      return await fetch(`${FATHOM_BASE}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...init.headers,
        },
        signal: timeoutSignal(20_000),
      });
    } catch {
      throw new FathomRetry(60_000);
    }
  };
  let response = await send(auth.token);
  if (response.status === 401) {
    await response.body?.cancel();
    auth = await grantAccessToken(ctx, grantId, {
      allowRetired: opts.allowRetired,
      staleVersion: auth.version,
    });
    response = await send(auth.token);
    if (response.status === 401) {
      await response.body?.cancel();
      await ctx.runMutation(internal.fathom.grants.refreshFailed, {
        grantId,
        holder: "api_401",
        expectedVersion: auth.version,
        reason: "unauthorized",
      });
      throw new FathomAuthLost("unauthorized");
    }
  }
  log.info("fathom.api.response", { grantId, status: response.status });
  if (response.ok || opts.allowed?.includes(response.status)) {
    if ((auth.state.lastAuthOkAt ?? 0) < Date.now() - 5 * 60_000)
      await ctx.runMutation(internal.fathom.grants.stampAuthOk, { grantId });
    return response;
  }
  await response.body?.cancel();
  if (response.status === 429) {
    const seconds = Number(response.headers.get("Retry-After"));
    const retryAfterMs = Math.max(60_000, Number.isFinite(seconds) ? seconds * 1000 : 0);
    await ctx.runMutation(internal.fathom.grants.noteRateLimited, {
      connectionId: auth.state.connectionId,
      retryAfterMs,
    });
    throw new FathomRetry(retryAfterMs, 429);
  }
  if (response.status >= 500) throw new FathomRetry(60_000, response.status);
  throw new FathomRequestRejected(response.status);
}

const createdWebhook = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  secret: z.string().startsWith("whsec_"),
});

/**
 * Registers the grant's own-recordings webhook at a fresh random route
 * (https://developers.fathom.ai/api-reference/webhooks/create-a-webhook).
 * Only the grant's own recordings: never `shared_*`. Saved only if the grant
 * is still current and the route still the one reserved; otherwise deleted.
 */
export async function registerGrantWebhook(
  ctx: ActionCtx,
  grantId: Id<"fathomGrants">,
): Promise<boolean> {
  const config = requireFathomConfig();
  const base = closerWebhookBase();
  if (!base) {
    log.warn("fathom.webhook.no_site_url", { grantId });
    return false;
  }
  const routeKey = randomToken(32);
  const routeKeyHash = await sha256Hex(routeKey);
  if (!(await ctx.runMutation(internal.fathom.grants.reserveRoute, { grantId, routeKeyHash })))
    return false;
  const body = (triggered_for: string[]) =>
    JSON.stringify({
      destination_url: `${base}${routeKey}`,
      triggered_for,
      include_transcript: true,
      include_summary: true,
      include_action_items: true,
    });
  let triggers = ["my_recordings", "my_shared_with_team_recordings"];
  let response = await grantFetch(
    ctx,
    grantId,
    "/webhooks",
    { method: "POST", body: body(triggers) },
    { allowed: [400, 422] },
  );
  if (response.status === 400 || response.status === 422) {
    // Accounts without a Team plan may reject the team trigger.
    await response.body?.cancel();
    triggers = ["my_recordings"];
    response = await grantFetch(ctx, grantId, "/webhooks", { method: "POST", body: body(triggers) });
  }
  const created = createdWebhook.parse(await response.json());
  const state = await ctx.runQuery(internal.fathom.grants.tokenState, { grantId });
  const saved =
    state !== null &&
    (await ctx.runMutation(internal.fathom.grants.saveWebhook, {
      grantId,
      routeKeyHash,
      webhookId: created.id,
      webhookSecretEnc: await sealSecret(
        config.tokenKey,
        created.secret,
        grantAad(state.tenantId, state.grantKey, "webhookSecret"),
      ),
      triggers,
    }));
  if (!saved) {
    await deleteGrantWebhook(ctx, grantId, created.id).catch(() =>
      log.warn("fathom.webhook.race_cleanup_failed", { grantId }),
    );
    return false;
  }
  log.info("fathom.webhook.registered", { grantId, triggers: triggers.length });
  return true;
}

/** Deletes one webhook with the grant's own token; 404 means already gone. */
export async function deleteGrantWebhook(
  ctx: ActionCtx,
  grantId: Id<"fathomGrants">,
  webhookId: string,
): Promise<void> {
  // https://developers.fathom.ai/api-reference/webhooks/delete-a-webhook
  await grantFetch(
    ctx,
    grantId,
    `/webhooks/${encodeURIComponent(webhookId)}`,
    { method: "DELETE" },
    { allowed: [404], allowRetired: true },
  );
}
