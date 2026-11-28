import { convexTest } from "convex-test";
import { RateLimiter } from "@convex-dev/rate-limiter";
import rateLimiter from "@convex-dev/rate-limiter/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerComponents } from "../../tests/bookingHarness";
import { api, components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { getErrorCode } from "../../lib/errors";
import { openSecret, sealSecret, sha256Base64Url, sha256Hex } from "../lib/secretBox";
import { FathomRetry } from "./client";
import { grantAad, stateAad } from "./config";
import { FathomAuthLost, grantAccessToken, grantFetch } from "./tokens";

const NOW = Date.parse("2026-03-11T12:00:00Z");
const MINUTE = 60_000;
const DAY = 86_400_000;
const TOKEN_URL = "https://api.fathom.ai/external/v1/oauth2/token";
const API_BASE = "https://api.fathom.ai/external/v1";
const AUTHORIZE_URL = "https://fathom.video/external/v1/oauth2/authorize";
const WEBHOOK_BASE = "https://site.example.com/webhooks/fathom/g/";
const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const CLIENT_SECRET = "client-secret-SHOULD-NOT-LOG";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("FATHOM_CLIENT_ID", "fathom_client_id");
  vi.stubEnv("FATHOM_CLIENT_SECRET", CLIENT_SECRET);
  vi.stubEnv("FATHOM_TOKEN_KEY", KEY);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
  vi.stubEnv("CONVEX_SITE_URL", "https://site.example.com");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- fixtures

async function fixture() {
  const t = convexTest({ schema, modules: convexTestModules, transactionLimits: true });
  registerComponents(t);
  rateLimiter.register(t, "rateLimiter");
  const ids = await t.run(async (ctx) => {
    const tenantId = await ctx.db.insert("tenants", {
      companyName: "OAuth test",
      contactEmail: "owner@example.com",
      workosOrgId: "org_test",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
    });
    const user = (workosUserId: string, email: string, role: Doc<"users">["role"]) =>
      ctx.db.insert("users", { tenantId, workosUserId, email, role, isActive: true });
    const closerId = await user("user_closer", "closer@example.com", "closer");
    const otherId = await user("user_other", "other@example.com", "closer");
    const adminId = await user("user_admin", "admin@example.com", "tenant_admin");
    return { tenantId, closerId, otherId, adminId };
  });
  const as = (subject: string) => t.withIdentity({ subject, org_id: "org_test" });
  return {
    t,
    ...ids,
    closer: as("user_closer"),
    other: as("user_other"),
    admin: as("user_admin"),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Identity = Fixture["closer"];

type Call = { url: string; method: string; body: string; headers: Record<string, string> };
type Handler = (call: Call, n: number) => Response | Promise<Response>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Routes fetch to the token endpoint or the API by URL, and records every call. */
function mockFathom(opts: { token?: Handler; api?: Handler } = {}) {
  const calls: Call[] = [];
  let tokenN = 0;
  let apiN = 0;
  const token: Handler =
    opts.token ??
    ((_c, n) => json({ access_token: `at_${n}`, refresh_token: `rt_${n}`, expires_in: 3600 }));
  const apiHandler: Handler =
    opts.api ??
    ((c) =>
      c.method === "POST" && c.url === `${API_BASE}/webhooks`
        ? json({ id: "wh_1", secret: "whsec_abc" })
        : json({ items: [] }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
      const call: Call = {
        url,
        method: init?.method ?? "GET",
        body: init?.body == null ? "" : String(init.body),
        headers,
      };
      calls.push(call);
      if (url === TOKEN_URL) return token(call, ++tokenN);
      if (url.startsWith(API_BASE)) return apiHandler(call, ++apiN);
      throw new Error(`Unexpected fetch ${url}`);
    }),
  );
  return {
    calls,
    tokenCalls: () => calls.filter((c) => c.url === TOKEN_URL),
    apiCalls: () => calls.filter((c) => c.url !== TOKEN_URL),
  };
}

/** The ConvexError code a call was rejected with, or "resolved". */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    const code = getErrorCode(error);
    if (code) return code;
    const data = (error as { data?: unknown }).data;
    if (typeof data === "string") {
      try {
        return (JSON.parse(data) as { code?: string }).code;
      } catch {
        /* fall through */
      }
    }
    return `non-convex: ${String(error)}`;
  }
  return "resolved";
}

async function startFlow(as: Identity) {
  const { authorizeUrl, nonce } = await as.action(api.fathom.closerOAuth.start, {});
  const url = new URL(authorizeUrl);
  return { url, state: url.searchParams.get("state")!, nonce };
}

function complete(as: Identity, args: { code: string; state: string; nonce: string }) {
  return as.action(api.fathom.closerOAuth.complete, args);
}

async function connectOnce(f: Fixture, code = "code_1") {
  const { state, nonce } = await startFlow(f.closer);
  await complete(f.closer, { code, state, nonce });
  return { state, nonce };
}

const attempts = (f: Fixture) => f.t.run((ctx) => ctx.db.query("fathomOAuthStates").take(100));
const grants = (f: Fixture) => f.t.run((ctx) => ctx.db.query("fathomGrants").take(100));
const connections = (f: Fixture) =>
  f.t.run((ctx) => ctx.db.query("fathomCloserConnections").take(100));
const scheduled = (f: Fixture) =>
  f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(100));

// ------------------------------------------------------------------ start

describe("closerOAuth.start", () => {
  it("lets only an active, signed-in closer start", async () => {
    const f = await fixture();
    expect(await codeOf(f.admin.action(api.fathom.closerOAuth.start, {}))).toBe(
      "auth.insufficient_permissions",
    );
    expect(await codeOf(f.t.action(api.fathom.closerOAuth.start, {}))).toBe(
      "auth.not_authenticated",
    );
    await f.t.run((ctx) => ctx.db.patch("users", f.closerId, { isActive: false }));
    expect(await codeOf(f.closer.action(api.fathom.closerOAuth.start, {}))).toBe(
      "auth.user_inactive",
    );
    expect(await attempts(f)).toHaveLength(0);
  });

  it("refuses with fathom.not_configured when the app isn't set up", async () => {
    const f = await fixture();
    vi.stubEnv("FATHOM_CLIENT_SECRET", "");
    expect(await codeOf(f.closer.action(api.fathom.closerOAuth.start, {}))).toBe(
      "fathom.not_configured",
    );
    expect(await attempts(f)).toHaveLength(0);
  });

  it("refuses while the connection is disconnecting", async () => {
    const f = await fixture();
    await f.t.run((ctx) =>
      ctx.db.insert("fathomCloserConnections", {
        tenantId: f.tenantId,
        userId: f.closerId,
        status: "disconnecting",
        revision: 3,
      }),
    );
    expect(await codeOf(f.closer.action(api.fathom.closerOAuth.start, {}))).toBe(
      "fathom.disconnecting",
    );
    expect(await attempts(f)).toHaveLength(0);
  });

  it("refuses a suspended tenant", async () => {
    const f = await fixture();
    await f.t.run((ctx) => ctx.db.patch("tenants", f.tenantId, { status: "suspended" }));
    expect(await codeOf(f.closer.action(api.fathom.closerOAuth.start, {}))).toBe(
      "fathom.not_allowed",
    );
    expect(await attempts(f)).toHaveLength(0);
  });

  it("allows five quick starts per closer before throttling", async () => {
    const f = await fixture();
    for (let i = 0; i < 5; i++) await startFlow(f.closer);

    expect(await codeOf(f.closer.action(api.fathom.closerOAuth.start, {}))).toBe(
      "fathom.too_many_attempts",
    );
    expect(await attempts(f)).toHaveLength(5);
    await expect(startFlow(f.other)).resolves.toHaveProperty("nonce");
  });

  it("stores only hashes with a 10-minute expiry and builds the authorize URL without PKCE", async () => {
    // Off by default: don't inherit a PKCE setting from the shell.
    vi.stubEnv("FATHOM_OAUTH_PKCE", "");
    const f = await fixture();
    const { url, state, nonce } = await startFlow(f.closer);
    expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe("fathom_client_id");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.com/callback/fathom");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("public_api");
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(url.searchParams.has("code_challenge")).toBe(false);
    expect(url.searchParams.has("code_challenge_method")).toBe(false);

    const [attempt] = await attempts(f);
    const [connection] = await connections(f);
    expect(attempt).toMatchObject({
      tenantId: f.tenantId,
      userId: f.closerId,
      connectionId: connection._id,
      connectionRevision: 0,
      stateHash: await sha256Hex(state),
      nonceHash: await sha256Hex(nonce),
      redirectUri: "https://app.example.com/callback/fathom",
      expiresAt: NOW + 10 * MINUTE,
    });
    expect(attempt.pkceVerifierEnc).toBeUndefined();
    expect(attempt.consumedAt).toBeUndefined();
    const stored = JSON.stringify(attempt);
    expect(stored).not.toContain(state);
    expect(stored).not.toContain(nonce);
    expect(connection).toMatchObject({ status: "disconnected", revision: 0 });
  });

  it("seals a PKCE verifier, sends an S256 challenge and the verifier only when FATHOM_OAUTH_PKCE=on", async () => {
    const f = await fixture();
    vi.stubEnv("FATHOM_OAUTH_PKCE", "on");
    const fathom = mockFathom();
    const { url, state, nonce } = await startFlow(f.closer);
    const [attempt] = await attempts(f);
    expect(attempt.pkceVerifierEnc).toMatch(/^v1:k1:/);
    const verifier = await openSecret(
      KEY,
      attempt.pkceVerifierEnc!,
      stateAad(f.tenantId, await sha256Hex(state)),
    );
    expect(attempt.pkceVerifierEnc).not.toContain(verifier);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(await sha256Base64Url(verifier));

    await complete(f.closer, { code: "code_pkce", state, nonce });
    const form = new URLSearchParams(fathom.tokenCalls()[0].body);
    expect(form.get("code_verifier")).toBe(verifier);
  });
});

// --------------------------------------------------------------- complete

describe("closerOAuth.complete", () => {
  it("connects: seals the tokens with the grant's AAD, opens history, activates and registers the webhook", async () => {
    const f = await fixture();
    const fathom = mockFathom();
    await connectOnce(f);

    const [token] = fathom.tokenCalls();
    const form = new URLSearchParams(token.body);
    expect(token.method).toBe("POST");
    expect(token.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("code_1");
    expect(form.get("redirect_uri")).toBe("https://app.example.com/callback/fathom");
    expect(form.get("client_id")).toBe("fathom_client_id");
    expect(form.has("code_verifier")).toBe(false);

    const [grant] = await grants(f);
    const [connection] = await connections(f);
    expect(grant).toMatchObject({
      tenantId: f.tenantId,
      userId: f.closerId,
      connectionId: connection._id,
      state: "active",
      tokenVersion: 1,
      liveWatermark: NOW,
      historyEpoch: 1,
      accessExpiresAt: NOW + 3600 * 1000,
      history: { fromMs: NOW - 30 * DAY, toMs: NOW, emails: ["closer@example.com"], epoch: 1 },
    });
    const aad = (field: "access" | "refresh" | "webhookSecret") =>
      grantAad(f.tenantId, grant.grantKey, field);
    expect(grant.accessTokenEnc).toMatch(/^v1:k1:/);
    expect(await openSecret(KEY, grant.accessTokenEnc!, aad("access"))).toBe("at_1");
    expect(await openSecret(KEY, grant.refreshTokenEnc!, aad("refresh"))).toBe("rt_1");
    await expect(openSecret(KEY, grant.accessTokenEnc!, aad("refresh"))).rejects.toThrow();
    expect(JSON.stringify(grant)).not.toMatch(/"(at|rt)_1"/);

    expect(connection).toMatchObject({
      status: "active",
      revision: 1,
      currentGrantId: grant._id,
      connectedAt: NOW,
    });
    expect((await attempts(f))[0].consumedAt).toBe(NOW);

    const webhook = fathom.apiCalls().find((c) => c.url === `${API_BASE}/webhooks`)!;
    expect(webhook.method).toBe("POST");
    expect(webhook.headers.authorization).toBe("Bearer at_1");
    const body = JSON.parse(webhook.body) as { destination_url: string; triggered_for: string[] };
    expect(body.triggered_for).toEqual(["my_recordings", "my_shared_with_team_recordings"]);
    expect(body.destination_url.startsWith(WEBHOOK_BASE)).toBe(true);
    const routeKey = body.destination_url.slice(WEBHOOK_BASE.length);
    expect(routeKey.length).toBeGreaterThan(20);
    expect(grant.webhookId).toBe("wh_1");
    expect(grant.routeKeyHash).toBe(await sha256Hex(routeKey));
    expect(await openSecret(KEY, grant.webhookSecretEnc!, aad("webhookSecret"))).toBe("whsec_abc");
    expect(grant.webhookTriggers).toEqual(["my_recordings", "my_shared_with_team_recordings"]);

    const jobs = await scheduled(f);
    expect(
      jobs.some((j) => j.name.includes("kickGrant") && j.args[0]?.grantId === grant._id),
    ).toBe(true);
  });

  it("on reconnect retires the previous grant, schedules its cleanup and bumps the revision", async () => {
    const f = await fixture();
    mockFathom();
    await connectOnce(f, "code_1");
    const [first] = await grants(f);
    await connectOnce(f, "code_2");
    const all = await grants(f);
    const old = all.find((g) => g._id === first._id)!;
    const fresh = all.find((g) => g._id !== first._id)!;
    expect(old).toMatchObject({ state: "retired", retiredAt: NOW });
    expect(fresh.state).toBe("active");
    const [connection] = await connections(f);
    expect(connection).toMatchObject({ status: "active", revision: 2, currentGrantId: fresh._id });
    const jobs = await scheduled(f);
    expect(
      jobs.some((j) => j.name.includes("cleanupGrant") && j.args[0]?.grantId === old._id),
    ).toBe(true);
  });

  it("uses an attempt once", async () => {
    const f = await fixture();
    const fathom = mockFathom();
    const { state, nonce } = await connectOnce(f);
    expect(await codeOf(complete(f.closer, { code: "again", state, nonce }))).toBe(
      "fathom.oauth_expired",
    );
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(await grants(f)).toHaveLength(1);
  });

  it("refuses an expired attempt", async () => {
    const f = await fixture();
    const fathom = mockFathom();
    const { state, nonce } = await startFlow(f.closer);
    vi.setSystemTime(NOW + 10 * MINUTE);
    expect(await codeOf(complete(f.closer, { code: "c", state, nonce }))).toBe(
      "fathom.oauth_expired",
    );
    expect(fathom.tokenCalls()).toHaveLength(0);
    expect(await grants(f)).toHaveLength(0);
  });

  it("refuses a wrong nonce without spending the attempt", async () => {
    const f = await fixture();
    const fathom = mockFathom();
    const { state, nonce } = await startFlow(f.closer);
    expect(await codeOf(complete(f.closer, { code: "c", state, nonce: "wrong" }))).toBe(
      "fathom.oauth_expired",
    );
    expect(fathom.tokenCalls()).toHaveLength(0);
    expect((await attempts(f))[0].consumedAt).toBeUndefined();
    await complete(f.closer, { code: "c", state, nonce });
    expect(await grants(f)).toHaveLength(1);
  });

  it("refuses another user's attempt and keeps it usable by its owner", async () => {
    const f = await fixture();
    const fathom = mockFathom();
    const { state, nonce } = await startFlow(f.closer);
    expect(await codeOf(complete(f.other, { code: "c", state, nonce }))).toBe(
      "fathom.oauth_wrong_user",
    );
    expect(fathom.tokenCalls()).toHaveLength(0);
    expect((await attempts(f))[0].consumedAt).toBeUndefined();
    await complete(f.closer, { code: "c", state, nonce });
    const [grant] = await grants(f);
    expect(grant.userId).toBe(f.closerId);
  });

  it("refuses with fathom.oauth_failed and stores nothing when the code exchange fails", async () => {
    const f = await fixture();
    const fathom = mockFathom({ token: () => json({ error: "invalid_grant" }, 400) });
    const { state, nonce } = await startFlow(f.closer);
    expect(await codeOf(complete(f.closer, { code: "bad", state, nonce }))).toBe(
      "fathom.oauth_failed",
    );
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(fathom.apiCalls()).toHaveLength(0);
    expect(await grants(f)).toHaveLength(0);
    const [connection] = await connections(f);
    expect(connection).toMatchObject({ status: "disconnected", revision: 0 });
    expect(connection.currentGrantId).toBeUndefined();
  });

  it("still connects when the webhook registration fails", async () => {
    const f = await fixture();
    mockFathom({ api: () => json({ error: "boom" }, 500) });
    await connectOnce(f);
    const [grant] = await grants(f);
    const [connection] = await connections(f);
    expect(grant.state).toBe("active");
    expect(grant.webhookId).toBeUndefined();
    expect(connection).toMatchObject({ status: "active", currentGrantId: grant._id });
  });

  it("never writes tokens, the client secret, the code, the state or the nonce to a log line", async () => {
    const f = await fixture();
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      });
    vi.stubEnv("FATHOM_OAUTH_PKCE", "on");
    const fathom = mockFathom({
      token: (c) =>
        new URLSearchParams(c.body).get("grant_type") === "refresh_token"
          ? json({ access_token: "at_REFRESHED_X", refresh_token: "rt_REFRESHED_X", expires_in: 3600 })
          : json({ access_token: "at_FIRST_X", refresh_token: "rt_FIRST_X", expires_in: 3600 }),
      api: (c, n) =>
        c.url === `${API_BASE}/webhooks`
          ? json({ id: "wh_1", secret: "whsec_SECRET_X" })
          : n === 2
            ? json({}, 401)
            : json({ items: [] }),
    });
    const { state, nonce } = await startFlow(f.closer);
    // A refused attempt by someone else first, then the owner's.
    await codeOf(complete(f.other, { code: "code_SECRET_ONE", state, nonce }));
    await complete(f.closer, { code: "code_SECRET_TWO", state, nonce });
    // A failed exchange too.
    const second = await startFlow(f.closer);
    const failing = mockFathom({ token: () => json({ error: "invalid_grant" }, 400) });
    await codeOf(complete(f.closer, { code: "code_SECRET_THREE", state: second.state, nonce: second.nonce }));
    expect(failing.tokenCalls()).toHaveLength(1);
    // A 401 that forces a refresh.
    const refreshing = mockFathom({
      token: () => json({ access_token: "at_REFRESHED_X", refresh_token: "rt_REFRESHED_X", expires_in: 3600 }),
      api: (_c, n) => (n === 1 ? json({}, 401) : json({ items: [] })),
    });
    const [grant] = await grants(f);
    const call401 = async (ctx: ActionCtx) => {
      const response = await grantFetch(ctx, grant._id, "/meetings");
      await response.body?.cancel();
    };
    await f.t.action(call401);
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(refreshing.tokenCalls()).toHaveLength(1);
    expect(lines.length).toBeGreaterThan(0);
    const secrets = [
      "at_FIRST_X",
      "rt_FIRST_X",
      "at_REFRESHED_X",
      "rt_REFRESHED_X",
      "whsec_SECRET_X",
      CLIENT_SECRET,
      "code_SECRET_ONE",
      "code_SECRET_TWO",
      "code_SECRET_THREE",
      state,
      nonce,
      second.state,
      second.nonce,
      KEY,
    ];
    for (const line of lines) for (const secret of secrets) expect(line).not.toContain(secret);
  });
});

// ------------------------------------------------- activation compare-and-set

describe("closerOAuth activation compare-and-set", () => {
  it("refuses a first sign-in callback after an admin disconnects its pending connection", async () => {
    const f = await fixture();
    mockFathom();
    const { state, nonce } = await startFlow(f.closer);
    const [connection] = await connections(f);
    expect(connection).toMatchObject({ status: "disconnected", revision: 0 });
    await f.admin.mutation(api.fathom.closerConnections.disconnectCloser, {
      connectionId: connection._id,
    });

    expect(await codeOf(complete(f.closer, { code: "first_code", state, nonce }))).toBe(
      "fathom.oauth_expired",
    );
    expect(await grants(f)).toEqual([]);
    expect((await connections(f))[0]).toMatchObject({ status: "disconnected", revision: 1 });
  });

  it("refuses when an admin disconnected after the sign-in started, and writes nothing", async () => {
    const f = await fixture();
    mockFathom();
    await connectOnce(f);
    const { state, nonce } = await startFlow(f.closer);
    await f.admin.mutation(api.fathom.closerConnections.disconnectCloser, {
      connectionId: (await connections(f))[0]._id,
    });
    const before = await connections(f);
    const grantsBefore = await grants(f);
    expect(before[0]).toMatchObject({ status: "disconnecting", revision: 2 });
    expect(await codeOf(complete(f.closer, { code: "c2", state, nonce }))).toBe(
      "fathom.oauth_expired",
    );
    expect(await connections(f)).toEqual(before);
    expect(await grants(f)).toEqual(grantsBefore);
  });

  it("lets only the first of two competing callbacks started at the same revision activate", async () => {
    const f = await fixture();
    mockFathom();
    const a = await startFlow(f.closer);
    const b = await startFlow(f.closer);
    expect((await attempts(f)).map((x) => x.connectionRevision)).toEqual([0, 0]);
    const results = await Promise.allSettled([
      complete(f.closer, { code: "ca", state: a.state, nonce: a.nonce }),
      complete(f.closer, { code: "cb", state: b.state, nonce: b.nonce }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(await codeOf(Promise.reject(rejected.reason))).toBe("fathom.oauth_expired");
    const all = await grants(f);
    expect(all).toHaveLength(1);
    const [connection] = await connections(f);
    expect(connection).toMatchObject({ status: "active", revision: 1, currentGrantId: all[0]._id });
  });

  it("refuses a later callback after another activation moved the revision", async () => {
    const f = await fixture();
    mockFathom();
    const a = await startFlow(f.closer);
    const b = await startFlow(f.closer);
    await complete(f.closer, { code: "ca", state: a.state, nonce: a.nonce });
    expect(await codeOf(complete(f.closer, { code: "cb", state: b.state, nonce: b.nonce }))).toBe(
      "fathom.oauth_expired",
    );
    expect(await grants(f)).toHaveLength(1);
  });

  it("refuses a tenant suspended mid-flow", async () => {
    const f = await fixture();
    mockFathom();
    const { state, nonce } = await startFlow(f.closer);
    await f.t.run((ctx) => ctx.db.patch("tenants", f.tenantId, { status: "suspended" }));
    expect(await codeOf(complete(f.closer, { code: "c", state, nonce }))).toBe(
      "fathom.oauth_expired",
    );
    expect(await grants(f)).toHaveLength(0);
    expect((await connections(f))[0]).toMatchObject({ status: "disconnected", revision: 0 });
  });

  it.each([
    ["deactivated", { isActive: false }, "auth.user_inactive"],
    ["no longer a closer", { role: "tenant_admin" as const }, "auth.insufficient_permissions"],
  ])("refuses a user %s mid-flow at the callback", async (_label, patch, code) => {
    const f = await fixture();
    mockFathom();
    const { state, nonce } = await startFlow(f.closer);
    await f.t.run((ctx) => ctx.db.patch("users", f.closerId, patch));
    expect(await codeOf(complete(f.closer, { code: "c", state, nonce }))).toBe(code);
    expect(await grants(f)).toHaveLength(0);
  });

  async function directActivation(f: Fixture) {
    const connectionId = await f.t.run((ctx) =>
      ctx.db.insert("fathomCloserConnections", {
        tenantId: f.tenantId,
        userId: f.closerId,
        status: "disconnected",
        revision: 4,
      }),
    );
    const args = {
      tenantId: f.tenantId,
      userId: f.closerId,
      connectionId,
      expectedRevision: 4,
      grantKey: "gk",
      accessTokenEnc: "enc_a",
      refreshTokenEnc: "enc_r",
      accessExpiresAt: NOW + 3600_000,
    };
    return { connectionId, args };
  }

  it.each([
    ["deactivated", { isActive: false }],
    ["no longer a closer", { role: "tenant_admin" as const }],
  ])("activateGrant refuses a user %s after the code exchange, writing nothing", async (_l, patch) => {
    const f = await fixture();
    const { args } = await directActivation(f);
    await f.t.run((ctx) => ctx.db.patch("users", f.closerId, patch));
    const before = await connections(f);
    expect(await f.t.mutation(internal.fathom.closerOAuth.activateGrant, args)).toEqual({
      ok: false,
      reason: "not_allowed",
    });
    expect(await grants(f)).toHaveLength(0);
    expect(await connections(f)).toEqual(before);
  });

  it("activateGrant refuses a changed revision, a disconnecting connection and a suspended tenant", async () => {
    const f = await fixture();
    const { connectionId, args } = await directActivation(f);
    expect(
      await f.t.mutation(internal.fathom.closerOAuth.activateGrant, { ...args, expectedRevision: 3 }),
    ).toEqual({ ok: false, reason: "revision_changed" });
    await f.t.run((ctx) =>
      ctx.db.patch("fathomCloserConnections", connectionId, { status: "disconnecting" }),
    );
    expect(await f.t.mutation(internal.fathom.closerOAuth.activateGrant, args)).toEqual({
      ok: false,
      reason: "revision_changed",
    });
    await f.t.run(async (ctx) => {
      await ctx.db.patch("fathomCloserConnections", connectionId, { status: "disconnected" });
      await ctx.db.patch("tenants", f.tenantId, { status: "suspended" });
    });
    expect(await f.t.mutation(internal.fathom.closerOAuth.activateGrant, args)).toEqual({
      ok: false,
      reason: "not_allowed",
    });
    expect(await grants(f)).toHaveLength(0);
    expect((await connections(f))[0]).toMatchObject({ status: "disconnected", revision: 4 });
    await f.t.run((ctx) => ctx.db.patch("tenants", f.tenantId, { status: "active" }));
    expect(await f.t.mutation(internal.fathom.closerOAuth.activateGrant, args)).toMatchObject({
      ok: true,
    });
  });
});

// ----------------------------------------------------------------- tokens

async function seedGrant(
  f: Fixture,
  opts: {
    accessExpiresAt?: number;
    state?: "active" | "retired";
    current?: boolean;
    connectionId?: Id<"fathomCloserConnections">;
  } = {},
) {
  const grantKey = `gk_${Math.random().toString(36).slice(2)}`;
  const accessTokenEnc = await sealSecret(KEY, "at_old", grantAad(f.tenantId, grantKey, "access"));
  const refreshTokenEnc = await sealSecret(KEY, "rt_old", grantAad(f.tenantId, grantKey, "refresh"));
  return f.t.run(async (ctx) => {
    const connectionId =
      opts.connectionId ??
      (await ctx.db.insert("fathomCloserConnections", {
        tenantId: f.tenantId,
        userId: f.closerId,
        status: "active",
        revision: 1,
      }));
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId: f.tenantId,
      userId: f.closerId,
      connectionId,
      grantKey,
      state: opts.state ?? "active",
      accessTokenEnc,
      refreshTokenEnc,
      // Default: inside the five-minute refresh margin.
      accessExpiresAt: opts.accessExpiresAt ?? NOW + 60_000,
      tokenVersion: 1,
      lastAuthOkAt: NOW,
      liveWatermark: NOW,
      historyEpoch: 1,
    });
    if (opts.current ?? true)
      await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
    return { connectionId, grantId, grantKey };
  });
}

const grantDoc = (f: Fixture, id: Id<"fathomGrants">) =>
  f.t.run((ctx) => ctx.db.get("fathomGrants", id));
const connectionDoc = (f: Fixture, id: Id<"fathomCloserConnections">) =>
  f.t.run((ctx) => ctx.db.get("fathomCloserConnections", id));

async function lostReason(promise: Promise<unknown>) {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return error instanceof FathomAuthLost ? error.reason : `other: ${String(error)}`;
  }
}

function tokenFor(f: Fixture, grantId: Id<"fathomGrants">, opts?: { allowRetired?: boolean }) {
  return f.t.action((ctx) => grantAccessToken(ctx, grantId, opts));
}

function fetchStatus(f: Fixture, grantId: Id<"fathomGrants">) {
  const go = async (ctx: ActionCtx) => {
    const response = await grantFetch(ctx, grantId, "/meetings");
    await response.body?.cancel();
    return response.status;
  };
  return f.t.action(go);
}

describe("Fathom tokens", () => {
  it.each([
    { status: 429, error: "rate_limited", delayMs: 120_000 },
    { status: 400, error: "invalid_client", delayMs: 30 * MINUTE },
    { status: 401, error: "invalid_client", delayMs: 30 * MINUTE },
  ])("keeps the refresh token usable after HTTP $status $error", async ({ status, error, delayMs }) => {
    const f = await fixture();
    const { grantId, connectionId } = await seedGrant(f);
    const fathom = mockFathom({
      token: (_call, n) => {
        if (n > 1) return json({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 });
        const response = json({ error }, status);
        if (status === 429) response.headers.set("Retry-After", "120");
        return response;
      },
    });

    const result = tokenFor(f, grantId);
    await expect(result).rejects.toBeInstanceOf(FathomRetry);
    await expect(result).rejects.toHaveProperty("delayMs", delayMs);
    const connection = await connectionDoc(f, connectionId);
    expect(connection).toMatchObject({ status: "active" });
    expect(connection?.lastErrorCode).toBeUndefined();
    const grant = await grantDoc(f, grantId);
    expect(grant).toMatchObject({ tokenVersion: 1 });
    // Held, unsent, until the retry time, so no other worker resends it sooner.
    expect(grant?.refreshLease).toMatchObject({ until: NOW + delayMs });
    expect(grant?.refreshLease?.dispatchedAt).toBeUndefined();
    expect(grant?.authLostAtVersion).toBeUndefined();
    await expect(tokenFor(f, grantId)).rejects.toBeInstanceOf(FathomRetry);
    expect(fathom.tokenCalls()).toHaveLength(1);

    vi.setSystemTime(NOW + delayMs);
    await expect(tokenFor(f, grantId)).resolves.toMatchObject({ token: "at_new", version: 2 });
    expect(fathom.tokenCalls().map(({ body }) => new URLSearchParams(body).get("refresh_token")))
      .toEqual(["rt_old", "rt_old"]);
  });

  it("releases the unsent refresh lease when token endpoint pacing refuses a slot", async () => {
    const f = await fixture();
    const { grantId, connectionId } = await seedGrant(f);
    const fathom = mockFathom();
    const limiter = new RateLimiter(components.rateLimiter);
    // Seed debt from the older uncapped bucket, beyond the old 45-second wait.
    await f.t.run((ctx) => limiter.limit(ctx, "fathomToken", {
      key: "app",
      reserve: true,
      count: 40,
      config: { kind: "token bucket", rate: 40, period: MINUTE, capacity: 5 },
    }));

    await expect(tokenFor(f, grantId)).rejects.toBeInstanceOf(FathomRetry);
    expect(fathom.tokenCalls()).toEqual([]);
    expect(await grantDoc(f, grantId)).not.toHaveProperty("refreshLease");
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });

    vi.setSystemTime(NOW + 2 * MINUTE);
    await expect(tokenFor(f, grantId)).resolves.toMatchObject({ version: 2 });
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });
  });

  it("serializes two concurrent refreshes into one POST and gives both callers the new token", async () => {
    // Real timers so the busy caller's 1.5 s wait elapses; Date stays fixed.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const f = await fixture();
    const { grantId } = await seedGrant(f);
    const fathom = mockFathom({
      token: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return json({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 });
      },
    });
    const [a, b] = await Promise.all([tokenFor(f, grantId), tokenFor(f, grantId)]);
    expect(fathom.tokenCalls()).toHaveLength(1);
    const form = new URLSearchParams(fathom.tokenCalls()[0].body);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("rt_old");
    expect([a.token, b.token]).toEqual(["at_new", "at_new"]);
    expect([a.version, b.version]).toEqual([2, 2]);
    const grant = await grantDoc(f, grantId);
    expect(grant).toMatchObject({ tokenVersion: 2, lastRefreshOkAt: NOW });
    expect(grant!.refreshLease).toBeUndefined();
    expect(
      await openSecret(KEY, grant!.refreshTokenEnc!, grantAad(f.tenantId, grant!.grantKey, "refresh")),
    ).toBe("rt_new");
  }, 20_000);

  it("doesn't treat a late invalid_grant as lost when a peer already refreshed", async () => {
    const f = await fixture();
    const { grantId, connectionId, grantKey } = await seedGrant(f);
    const peerAccess = await sealSecret(KEY, "at_peer", grantAad(f.tenantId, grantKey, "access"));
    const peerRefresh = await sealSecret(KEY, "rt_peer", grantAad(f.tenantId, grantKey, "refresh"));
    const fathom = mockFathom({
      token: async () => {
        // A peer's refresh lands while ours is in flight.
        await f.t.run((ctx) =>
          ctx.db.patch("fathomGrants", grantId, {
            tokenVersion: 2,
            accessTokenEnc: peerAccess,
            refreshTokenEnc: peerRefresh,
            accessExpiresAt: NOW + 3600_000,
          }),
        );
        return json({ error: "invalid_grant" }, 400);
      },
    });
    expect(await tokenFor(f, grantId)).toMatchObject({ token: "at_peer", version: 2 });
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });
    expect((await grantDoc(f, grantId))!.authLostAtVersion).toBeUndefined();
    expect(
      await f.t.mutation(internal.fathom.grants.refreshFailed, {
        grantId,
        holder: "late",
        expectedVersion: 1,
        reason: "invalid_grant",
      }),
    ).toBe("peer_refreshed");
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });
  });

  it.each([
    ["a 5xx", () => json({}, 503)],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ])("turns the closer to Reconnect (auth_unclear) after %s without a second POST", async (_l, token) => {
    const f = await fixture();
    const { grantId, connectionId } = await seedGrant(f);
    const fathom = mockFathom({ token });
    expect(await lostReason(tokenFor(f, grantId))).toBe("unclear");
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(await connectionDoc(f, connectionId)).toMatchObject({
      status: "needs_reconnect",
      lastErrorCode: "auth_unclear",
    });
    expect((await grantDoc(f, grantId))!.authLostAtVersion).toBe(1);
  });

  // grants.ts: "An unclear outcome is never resent; the closer reconnects."
  it("never resends the refresh token on a later call after an unclear outcome", async () => {
    const f = await fixture();
    const { grantId } = await seedGrant(f);
    const fathom = mockFathom({ token: () => json({}, 503) });
    expect(await lostReason(tokenFor(f, grantId))).toBe("unclear");
    await lostReason(tokenFor(f, grantId));
    expect(fathom.tokenCalls()).toHaveLength(1);
  });

  it("turns the closer to Reconnect (auth_invalid_grant) when Fathom refuses the refresh token", async () => {
    const f = await fixture();
    const { grantId, connectionId } = await seedGrant(f);
    const fathom = mockFathom({ token: () => json({ error: "invalid_grant" }, 400) });
    expect(await lostReason(tokenFor(f, grantId))).toBe("invalid_grant");
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(await connectionDoc(f, connectionId)).toMatchObject({
      status: "needs_reconnect",
      lastErrorCode: "auth_invalid_grant",
    });
  });

  it("never changes the current grant's connection when a retired grant's refresh fails", async () => {
    const f = await fixture();
    const current = await seedGrant(f, { accessExpiresAt: NOW + 3600_000 });
    const retired = await seedGrant(f, {
      connectionId: current.connectionId,
      state: "retired",
      current: false,
    });
    const before = await connectionDoc(f, current.connectionId);
    const fathom = mockFathom({ token: () => json({ error: "invalid_grant" }, 400) });
    expect(await lostReason(tokenFor(f, retired.grantId, { allowRetired: true }))).toBe(
      "invalid_grant",
    );
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(await connectionDoc(f, current.connectionId)).toEqual(before);
    expect(await lostReason(tokenFor(f, retired.grantId))).toBe("retired");
  });

  it("refreshes once and retries once on a 401", async () => {
    const f = await fixture();
    const { grantId, connectionId } = await seedGrant(f, { accessExpiresAt: NOW + 3600_000 });
    const fathom = mockFathom({ api: (_c, n) => (n === 1 ? json({}, 401) : json({ items: [] })) });
    expect(await fetchStatus(f, grantId)).toBe(200);
    expect(fathom.tokenCalls()).toHaveLength(1);
    const apiCalls = fathom.apiCalls();
    expect(apiCalls).toHaveLength(2);
    expect(apiCalls[0].headers.authorization).toBe("Bearer at_old");
    expect(apiCalls[1].headers.authorization).toBe("Bearer at_1");
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });
  });

  it("turns the closer to Reconnect (auth_unauthorized) after a second 401", async () => {
    const f = await fixture();
    const { grantId, connectionId } = await seedGrant(f, { accessExpiresAt: NOW + 3600_000 });
    const fathom = mockFathom({ api: () => json({}, 401) });
    expect(await lostReason(fetchStatus(f, grantId))).toBe("unauthorized");
    expect(fathom.tokenCalls()).toHaveLength(1);
    expect(fathom.apiCalls()).toHaveLength(2);
    expect(await connectionDoc(f, connectionId)).toMatchObject({
      status: "needs_reconnect",
      lastErrorCode: "auth_unauthorized",
    });
  });

  it("retries a second 401 when a peer has already saved a newer token", async () => {
    const f = await fixture();
    const { grantId, connectionId, grantKey } = await seedGrant(f, { accessExpiresAt: NOW + 3600_000 });
    const peerTokens = {
      grantId,
      expectedVersion: 2,
      accessTokenEnc: await sealSecret(KEY, "at_peer", grantAad(f.tenantId, grantKey, "access")),
      refreshTokenEnc: await sealSecret(KEY, "rt_peer", grantAad(f.tenantId, grantKey, "refresh")),
      accessExpiresAt: NOW + 3600_000,
    };
    const fathom = mockFathom({
      api: async (_call, n) => {
        if (n === 2) await f.t.mutation(internal.fathom.grants.completeRefresh, peerTokens);
        return json({}, 401);
      },
    });

    const result = fetchStatus(f, grantId);
    await expect(result).rejects.toBeInstanceOf(FathomRetry);
    await expect(result).rejects.toHaveProperty("delayMs", 5_000);
    expect(fathom.apiCalls().map((call) => call.headers.authorization))
      .toEqual(["Bearer at_old", "Bearer at_1"]);
    const grant = await grantDoc(f, grantId);
    expect(grant).toMatchObject({ tokenVersion: 3, accessTokenEnc: peerTokens.accessTokenEnc });
    expect(grant?.authLostAtVersion).toBeUndefined();
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });
  });

  it("acknowledges a repeated refresh save and advances the token version once", async () => {
    const f = await fixture();
    const { grantId, grantKey } = await seedGrant(f);
    const args = {
      grantId,
      expectedVersion: 1,
      accessTokenEnc: await sealSecret(KEY, "at_new", grantAad(f.tenantId, grantKey, "access")),
      refreshTokenEnc: await sealSecret(KEY, "rt_new", grantAad(f.tenantId, grantKey, "refresh")),
      accessExpiresAt: NOW + 3600_000,
    };

    expect(await f.t.mutation(internal.fathom.grants.completeRefresh, args)).toBe(true);
    expect(await f.t.mutation(internal.fathom.grants.completeRefresh, args)).toBe(true);
    expect(await grantDoc(f, grantId)).toMatchObject({
      tokenVersion: 2,
      accessTokenEnc: args.accessTokenEnc,
      refreshTokenEnc: args.refreshTokenEnc,
    });
  });

  it("a late completeRefresh at the version that lost authorization turns the connection back to active", async () => {
    const f = await fixture();
    const { grantId, connectionId, grantKey } = await seedGrant(f);
    await f.t.mutation(internal.fathom.grants.refreshFailed, {
      grantId,
      holder: "h",
      expectedVersion: 1,
      reason: "unclear",
    });
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "needs_reconnect" });
    const saved = await f.t.mutation(internal.fathom.grants.completeRefresh, {
      grantId,
      expectedVersion: 1,
      accessTokenEnc: await sealSecret(KEY, "at_late", grantAad(f.tenantId, grantKey, "access")),
      refreshTokenEnc: await sealSecret(KEY, "rt_late", grantAad(f.tenantId, grantKey, "refresh")),
      accessExpiresAt: NOW + 3600_000,
    });
    expect(saved).toBe(true);
    const connection = await connectionDoc(f, connectionId);
    expect(connection).toMatchObject({ status: "active" });
    expect(connection!.lastErrorCode).toBeUndefined();
    const grant = await grantDoc(f, grantId);
    expect(grant).toMatchObject({ tokenVersion: 2 });
    expect(grant!.authLostAtVersion).toBeUndefined();
  });
});

describe("Fathom grant checks at dispatch and save", () => {
  it("doesn't send a request while the connection waits for Reconnect", async () => {
    const f = await fixture();
    const { grantId, connectionId } = await seedGrant(f, { accessExpiresAt: NOW + 60 * MINUTE });
    await f.t.run((ctx) =>
      ctx.db.patch("fathomCloserConnections", connectionId, { status: "needs_reconnect" }),
    );
    const fathom = mockFathom();
    expect(await lostReason(fetchStatus(f, grantId))).toBe("retired");
    expect(fathom.calls).toHaveLength(0);
  });

  it("clears the last sync time when a reconnect activates a new grant", async () => {
    const f = await fixture();
    mockFathom();
    await connectOnce(f, "code_1");
    const [connection] = await connections(f);
    await f.t.run((ctx) =>
      ctx.db.patch("fathomCloserConnections", connection._id, { lastSyncedAt: NOW - 300 * MINUTE }),
    );
    await connectOnce(f, "code_2");
    const [after] = await connections(f);
    expect(after.lastSyncedAt).toBeUndefined();
  });

  it("answers true to a retried webhook save that already went through, and false to another webhook", async () => {
    const f = await fixture();
    const { grantId } = await seedGrant(f);
    await f.t.run((ctx) =>
      ctx.db.patch("fathomGrants", grantId, { routeKeyHash: "route-hash", routeReservedAt: NOW }),
    );
    const args = {
      grantId,
      routeKeyHash: "route-hash",
      webhookId: "wh_1",
      webhookSecretEnc: "v1:k1:iv:ct",
      triggers: ["my_recordings"],
    };
    expect(await f.t.mutation(internal.fathom.grants.saveWebhook, args)).toBe(true);
    expect(await f.t.mutation(internal.fathom.grants.saveWebhook, args)).toBe(true);
    expect(await f.t.mutation(internal.fathom.grants.saveWebhook, { ...args, webhookId: "wh_2" })).toBe(false);
    expect((await grantDoc(f, grantId))?.webhookId).toBe("wh_1");
  });
});
