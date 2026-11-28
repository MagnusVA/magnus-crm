import { HOUR, MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { z } from "zod";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { openSecret, randomToken, sealSecret, sha256Hex } from "../lib/secretBox";
import { timeoutSignal } from "../lib/timeoutSignal";
import { log, reportError } from "../lib/observability/log";
import { FATHOM_BASE, FathomRetry } from "./client";
import {
  closerWebhookBase,
  fathomAppWebhookSecret,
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
// maxReserved bounds how far ahead a caller may book a slot (about 36 seconds
// at each rate); a caller past it is refused without using any capacity and
// tries again later.
export const fathomLimiter = new RateLimiter(components.rateLimiter, {
  fathomGeneral: { kind: "token bucket", rate: 40, period: MINUTE, capacity: 5, maxReserved: 24 },
  fathomHeavy: { kind: "token bucket", rate: 20, period: MINUTE, capacity: 3, maxReserved: 12 },
  // After a 429 heavy calls slow to one every 12 seconds, with no burst.
  fathomHeavySlow: { kind: "token bucket", rate: 5, period: MINUTE, capacity: 1, maxReserved: 3 },
  // The token endpoint allows 60 a minute per app: refreshes get their own
  // share so sign-ins can never starve them.
  fathomToken: { kind: "token bucket", rate: 25, period: MINUTE, capacity: 5, maxReserved: 15 },
  fathomTokenExchange: { kind: "token bucket", rate: 15, period: MINUTE, capacity: 3, maxReserved: 9 },
  // Sign-ins one closer may start, so one person can't use up the exchanges.
  fathomConnectStart: { kind: "token bucket", rate: 10, period: HOUR, capacity: 5 },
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

/**
 * The app's settings. Missing settings pause token work instead of failing
 * it: the grant's tokens and retries are kept until the settings return.
 */
export function requireFathomConfig(): FathomOAuthConfig {
  const config = fathomOAuthConfig();
  if (!config) throw new FathomRetry(30 * 60_000);
  return config;
}

async function sleep(ms: number) {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Books a rate-limit slot and waits for it. When the booking is refused
 * (too many callers ahead), nothing is used and the scheduler retries later,
 * spread out so the callers don't all come back at once.
 */
async function waitForSlot(
  ctx: ActionCtx,
  name: "fathomGeneral" | "fathomHeavy" | "fathomHeavySlow" | "fathomToken" | "fathomTokenExchange",
  key: string,
) {
  const result = await fathomLimiter.limit(ctx, name, { key, reserve: true });
  if (!result.ok) throw new FathomRetry((result.retryAfter ?? 0) + 5_000 + Math.random() * 25_000);
  await sleep(result.retryAfter ?? 0);
}

const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});

type TokenOutcome =
  | { kind: "ok"; accessToken: string; refreshToken: string; expiresAt: number }
  | { kind: "invalid_grant" }
  | { kind: "unclear" }
  // Definite answers that the grant wasn't looked at, so its refresh token is unspent.
  | { kind: "client_rejected" }
  | { kind: "rate_limited"; retryAfterMs: number };

/**
 * POSTs to Fathom's token endpoint (form-encoded, per
 * https://developers.fathom.ai/sdks/oauth). A 429 or a refused app
 * (invalid_client, RFC 6749 §5.2) leaves the grant untouched; other 4xx
 * refuse the grant; anything that may have reached Fathom without an answer
 * is unclear.
 */
async function postToken(
  ctx: ActionCtx,
  config: FathomOAuthConfig,
  body: Record<string, string>,
  opts: { fallbackRefreshToken?: string; paced?: boolean } = {},
): Promise<TokenOutcome> {
  if (!opts.paced)
    await waitForSlot(
      ctx,
      body.grant_type === "authorization_code" ? "fathomTokenExchange" : "fathomToken",
      "app",
    );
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
  if (response.status === 429) {
    const seconds = Number(response.headers.get("Retry-After"));
    await response.body?.cancel();
    log.info("fathom.oauth.token_response", { status: 429, grantType: body.grant_type });
    return {
      kind: "rate_limited",
      retryAfterMs: Math.max(60_000, Number.isFinite(seconds) ? seconds * 1000 : 0),
    };
  }
  if (response.status >= 400 && response.status < 500) {
    // The error code only (never the description), per RFC 6749 §5.2.
    const oauthError = await response
      .json()
      .then((data: unknown) =>
        data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
          ? (data as { error: string }).error
          : undefined,
      )
      .catch(() => undefined);
    log.info("fathom.oauth.token_response", {
      status: response.status,
      grantType: body.grant_type,
      oauthError,
    });
    return oauthError === "invalid_client" || oauthError === "unauthorized_client"
      ? { kind: "client_rejected" }
      : { kind: "invalid_grant" };
  }
  log.info("fathom.oauth.token_response", { status: response.status, grantType: body.grant_type });
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: "unclear" };
  }
  try {
    const data = tokenResponse.parse(await response.json());
    const refreshToken = data.refresh_token ?? opts.fallbackRefreshToken;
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
      // Waiting out another worker's 429: a local wait (no status), so a
      // cleanup doesn't spend an attempt on it.
      if (lease.held) throw new FathomRetry(Math.max(1_000, lease.until - Date.now()));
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
    // Pace first: a refresh is marked as sent only right before it leaves.
    try {
      await waitForSlot(ctx, "fathomToken", "app");
    } catch (error) {
      await ctx.runMutation(internal.fathom.grants.releaseRefreshLease, { grantId, holder });
      throw error;
    }
    if (!(await ctx.runMutation(internal.fathom.grants.markRefreshDispatched, { grantId, holder })))
      continue;
    const outcome = await postToken(
      ctx,
      config,
      { grant_type: "refresh_token", refresh_token: refreshToken },
      { fallbackRefreshToken: refreshToken, paced: true },
    );
    if (outcome.kind === "rate_limited" || outcome.kind === "client_rejected") {
      // Fathom answered without using the refresh token: keep it, try later.
      const retryMs = outcome.kind === "rate_limited" ? outcome.retryAfterMs : 30 * 60_000;
      // Held until then, so other workers don't resend it straight away.
      await ctx.runMutation(internal.fathom.grants.releaseRefreshLease, {
        grantId,
        holder,
        answered: true,
        retryAt: Date.now() + retryMs,
      });
      if (outcome.kind === "client_rejected")
        reportError("fathom.oauth.client_rejected", new Error("Fathom refused the app's credentials"), {
          grantId,
          integration: "fathom",
        });
      throw new FathomRetry(retryMs, outcome.kind === "rate_limited" ? 429 : 401);
    }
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

/** Waits out the closer's current 429 cooldown, or hands a long one to the scheduler. */
async function waitOutCooldown(ctx: ActionCtx, connectionId: Id<"fathomCloserConnections">) {
  const pacing = await ctx.runQuery(internal.fathom.grants.pacingState, { connectionId });
  const cooldown = (pacing.cooldownUntil ?? 0) - Date.now();
  if (cooldown > MAX_WAIT_MS) throw new FathomRetry(cooldown);
  await sleep(cooldown);
  return pacing;
}

/**
 * Waits out a 429 cooldown and the closer's rate-limit buckets, scarcest
 * first so a refused booking wastes nothing. Rechecks the cooldown and the
 * heavy slowdown at dispatch: another worker may have hit a 429 meanwhile.
 */
async function pace(ctx: ActionCtx, connectionId: Id<"fathomCloserConnections">, heavy: boolean) {
  const key = connectionId;
  let slowed = false;
  const pacing = await waitOutCooldown(ctx, connectionId);
  if (heavy && (pacing.heavySlowUntil ?? 0) > Date.now()) {
    await waitForSlot(ctx, "fathomHeavySlow", key);
    slowed = true;
  }
  if (heavy) await waitForSlot(ctx, "fathomHeavy", key);
  await waitForSlot(ctx, "fathomGeneral", key);
  let now = await ctx.runQuery(internal.fathom.grants.pacingState, { connectionId });
  if (heavy && !slowed && (now.heavySlowUntil ?? 0) > Date.now()) {
    await waitForSlot(ctx, "fathomHeavySlow", key);
    now = await ctx.runQuery(internal.fathom.grants.pacingState, { connectionId });
  }
  // Callers that waited on the same cooldown would all leave at once:
  // when one started meanwhile, try again later with fresh slots.
  const cooldown = (now.cooldownUntil ?? 0) - Date.now();
  if (cooldown > 0) throw new FathomRetry(cooldown + Math.random() * 15_000);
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
    await pace(ctx, auth.state.connectionId, opts.heavy ?? false);
    if (!opts.allowRetired) {
      // A disconnect or Reconnect may have come while this waited for its slot.
      const now = await ctx.runQuery(internal.fathom.grants.tokenState, { grantId });
      if (!now?.current) throw new FathomAuthLost("retired");
    }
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
      // Status 0: no answer from Fathom, which still counts as an attempt.
      throw new FathomRetry(60_000, 0);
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
      const verdict = await ctx.runMutation(internal.fathom.grants.refreshFailed, {
        grantId,
        holder: "api_401",
        expectedVersion: auth.version,
        reason: "unauthorized",
      });
      // Another worker saved newer tokens meanwhile: try again with them.
      if (verdict === "peer_refreshed") throw new FathomRetry(5_000, 401);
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
  // Documented as always present; OAuth apps may instead sign with the
  // app-level secret, so a missing one falls back to FATHOM_WEBHOOK_SECRET.
  secret: z.string().startsWith("whsec_").nullish(),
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
  let saved = false;
  try {
    const body = (triggered_for: string[], withContent: boolean) =>
      JSON.stringify({
        destination_url: `${base}${routeKey}`,
        triggered_for,
        include_transcript: withContent,
        include_summary: withContent,
        include_action_items: true,
      });
    // Accounts without a Team plan may reject the team trigger, and OAuth apps
    // may not get transcripts or summaries in deliveries (ingest fetches them).
    const attempts: [string[], boolean][] = [
      [["my_recordings", "my_shared_with_team_recordings"], true],
      [["my_recordings"], true],
      [["my_recordings"], false],
    ];
    let triggers: string[] = [];
    let response: Response | undefined;
    for (const [index, [triggeredFor, withContent]] of attempts.entries()) {
      const last = index === attempts.length - 1;
      response = await grantFetch(
        ctx,
        grantId,
        "/webhooks",
        { method: "POST", body: body(triggeredFor, withContent) },
        last ? {} : { allowed: [400, 422] },
      );
      triggers = triggeredFor;
      if (response.status !== 400 && response.status !== 422) break;
      await response.body?.cancel();
    }
    const created = createdWebhook.parse(await response!.json());
    const secret = created.secret ?? fathomAppWebhookSecret();
    if (!secret) log.warn("fathom.webhook.no_secret", { grantId });
    const state = await ctx.runQuery(internal.fathom.grants.tokenState, { grantId });
    const save = async () =>
      state !== null &&
      secret !== undefined &&
      (await ctx.runMutation(internal.fathom.grants.saveWebhook, {
        grantId,
        routeKeyHash,
        webhookId: created.id,
        webhookSecretEnc: await sealSecret(
          config.tokenKey,
          secret,
          grantAad(state.tenantId, state.grantKey, "webhookSecret"),
        ),
        triggers,
      }));
    try {
      saved = await save();
    } catch {
      // Once more (a save that went through answers true); then it's handled
      // like a lost race below, so the new webhook isn't left behind.
      saved = await save().catch(() => false);
    }
    if (!saved) {
      // A retired grant keeps the webhook for its cleanup, which retries the
      // delete; otherwise delete it now (the grant's token still works).
      const parked = await ctx.runMutation(internal.fathom.grants.parkWebhook, {
        grantId,
        routeKeyHash,
        webhookId: created.id,
      });
      if (!parked)
        await deleteGrantWebhook(ctx, grantId, created.id).catch(() =>
          log.warn("fathom.webhook.race_cleanup_failed", { grantId }),
        );
      return false;
    }
    log.info("fathom.webhook.registered", { grantId, triggers: triggers.length });
    return true;
  } finally {
    if (!saved) await ctx.runMutation(internal.fathom.grants.releaseRoute, { grantId, routeKeyHash });
  }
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
