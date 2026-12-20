import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { getStoredTenantCalendlyConnection } from "../lib/tenantCalendlyConnection";
import schema from "../schema";
import { convexTestModules } from "../test.setup";

const NOW = Date.parse("2026-05-13T12:00:00Z");
const CALENDLY = "https://api.calendly.com";
const TOKEN_URL = "https://auth.calendly.com/oauth/token";
const ORGANIZATION = `${CALENDLY}/organizations/existing`;
const USER = `${CALENDLY}/users/owner`;
const WEBHOOK = `${CALENDLY}/webhook_subscriptions/existing`;
const oauth = api.calendly.oauth;
const sessions = internal.calendly.oauthMutations;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("CALENDLY_CLIENT_ID", "calendly_test");
  vi.stubEnv("CALENDLY_CLIENT_SECRET", "calendly_test_secret");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
  vi.stubEnv("CONVEX_SITE_URL", "https://convex.example.com");
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function fixture({ existing = false, pending = false } = {}) {
  const t = convexTest(schema, convexTestModules);
  const { tenantId, otherId } = await t.run(async ({ db }) => {
    const insertTenant = async (org: string, status: Doc<"tenants">["status"]) => {
      const id = await db.insert("tenants", {
        companyName: org,
        contactEmail: `${org}@example.com`,
        workosOrgId: org,
        inviteExpiresAt: NOW - 1,
        inviteRedeemedAt: NOW - 2,
        createdBy: "test",
        status,
        ...(status === "active" ? { bookingProvider: "calvana", onboardingCompletedAt: NOW - 1 } : {}),
      });
      if (status === "active") {
        await db.insert("calvanaConnections", {
          tenantId: id,
          workspaceId: `wsp_${org}`,
          name: org,
          timezone: "UTC",
          key: "sealed-key",
          endpointId: `endpoint_${org}`,
          secret: "sealed-secret",
          routeHash: `route_${org}`,
          generation: 1,
          connectedAt: NOW - 1,
          checkedAt: NOW - 1,
          verifiedAt: NOW - 1,
          catalog: { calendars: [], forms: [], members: [] },
        });
      }
      return id;
    };
    const tenantId = await insertTenant("org_booking", pending ? "pending_calendly" : "active");
    const otherId = await insertTenant("org_other", "active");
    const user = (subject: string, role: Doc<"users">["role"], tenant = tenantId) =>
      db.insert("users", {
        tenantId: tenant,
        workosUserId: subject,
        email: `${subject}@example.com`,
        role,
        isActive: true,
      });
    const ownerId = await user("user_owner", "tenant_master");
    await db.patch("tenants", tenantId, { tenantOwnerId: ownerId });
    await user("user_admin", "tenant_admin");
    await user("user_closer", "closer");
    await user("user_other", "tenant_admin", otherId);
    if (existing) {
      await db.insert("tenantCalendlyConnections", {
        tenantId,
        connectionStatus: "connected",
        calendlyAccessToken: "old-access",
        calendlyRefreshToken: "old-refresh",
        calendlyOrganizationUri: ORGANIZATION,
        calendlyUserUri: USER,
        calendlyWebhookUri: WEBHOOK,
        calendlyWebhookSigningKey: "current-secret",
      });
    }
    return { tenantId, otherId };
  });
  const as = (subject: string, org_id = "org_booking") => t.withIdentity({ subject, org_id });
  return {
    t,
    tenantId,
    otherId,
    owner: as("user_owner"),
    admin: as("user_admin"),
    closer: as("user_closer"),
    outsider: as("user_other", "org_other"),
    changedOrg: as("user_owner", "org_other"),
    tenant: (id = tenantId) => t.run(({ db }) => db.get("tenants", id)),
    connection: (id = tenantId) => t.run((ctx) => getStoredTenantCalendlyConnection(ctx, id)),
  };
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response> = (url) => {
    throw new Error(`Unexpected request: ${url}`);
  },
) {
  const fetch = vi.fn(handler);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function tokens(prefix: string) {
  return { access_token: `${prefix}-access`, refresh_token: `${prefix}-refresh`, expires_in: 3600 };
}

function mockExchange({
  organization = ORGANIZATION,
  onToken,
  existingCallback,
}: {
  existingCallback?: string;
  organization?: string;
  onToken?: () => Promise<void>;
} = {}) {
  return mockFetch(async (url) => {
    if (url === TOKEN_URL) {
      await onToken?.();
      return Response.json({ ...tokens("new"), organization, owner: USER });
    }
    if (url === `${CALENDLY}/users/me`) return Response.json({ resource: { uri: USER } });
    if (existingCallback && url === `${CALENDLY}/webhook_subscriptions`)
      return new Response(null, { status: 409 });
    if (existingCallback && url.startsWith(`${CALENDLY}/webhook_subscriptions?`)) {
      return Response.json({
        collection: [{ uri: WEBHOOK, callback_url: existingCallback, state: "active" }],
      });
    }
    if (url === `${CALENDLY}/webhook_subscriptions`) return Response.json({ resource: { uri: WEBHOOK } });
    if (url.startsWith(`${CALENDLY}/organization_memberships?`)) return Response.json({ collection: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
}

function grant(verifier: string, organizationUri = ORGANIZATION) {
  return {
    verifier,
    organizationUri,
    userUri: USER,
    webhookUri: WEBHOOK,
    webhookSecret: "current-secret",
    accessToken: "new-access",
    refreshToken: "new-refresh",
    tokenExpiresAt: NOW + 3_600_000,
  };
}

describe("Calendly OAuth after selecting Calvana", () => {
  it.each(["owner", "admin"] as const)(
    "lets the active %s connect without switching providers",
    async (role) => {
      const f = await fixture();
      const fetch = mockExchange();
      const { tenantId } = f;
      const tenantOwnerId = (await f.tenant())?.tenantOwnerId;
      const { authorizeUrl } = await f[role].action(oauth.startOAuth, { tenantId });
      expect(new URL(authorizeUrl).searchParams.get("code_challenge")).toBeTruthy();
      const session = await f.connection();
      expect(session?.codeVerifier).toBeTruthy();

      await expect(
        f[role].action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" }),
      ).resolves.toEqual({ success: true });
      expect(new URLSearchParams(String(fetch.mock.calls[0]?.[1]?.body)).get("code_verifier")).toBe(
        session?.codeVerifier,
      );
      const connection = await f.connection();
      expect(connection).toMatchObject({
        connectionStatus: "connected",
        calendlyOrganizationUri: ORGANIZATION,
        calendlyRefreshToken: "new-refresh",
        calendlyWebhookUri: WEBHOOK,
      });
      expect(connection?.codeVerifier).toBeUndefined();
      expect(await f.tenant()).toMatchObject({
        status: "active",
        bookingProvider: "calvana",
        onboardingCompletedAt: NOW - 1,
        tenantOwnerId,
      });
      await f.t.finishAllScheduledFunctions(vi.runAllTimers);
    },
  );

  it("reuses a healthy subscription on reconnect without creating a delivery gap", async () => {
    const f = await fixture({ existing: true });
    mockExchange({ existingCallback: `https://convex.example.com/webhooks/calendly?tenantId=${f.tenantId}` });
    await f.admin.action(oauth.startOAuth, { tenantId: f.tenantId });
    await f.admin.action(oauth.exchangeCodeAndProvision, { tenantId: f.tenantId, code: "renew" });
    const stored = await f.connection();
    expect(stored?.deliveryGapAt).toBeUndefined();
    expect(stored?.calendlyWebhookSigningKey).toBe("current-secret");
    await f.t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("keeps an invitation review open when OAuth replaces a missing subscription", async () => {
    const f = await fixture({ existing: true });
    const stored = (await f.connection())!;
    await f.t.run(({ db }) =>
      db.patch("tenantCalendlyConnections", stored._id, {
        calendlyWebhookUri: WEBHOOK + "-missing",
        lastWebhookVerifiedAt: NOW - 100,
      }),
    );
    mockExchange();
    await f.admin.action(oauth.startOAuth, { tenantId: f.tenantId });
    await f.admin.action(oauth.exchangeCodeAndProvision, { tenantId: f.tenantId, code: "renew" });
    const updated = await f.connection();
    expect(updated?.calendlyWebhookUri).toBe(WEBHOOK);
    expect(updated?.lastWebhookVerifiedAt).toBeUndefined();
    expect(updated?.deliveryGapAt).toBe(NOW);
    await f.t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("keeps first signup owner-only and defaults it to Calendly", async () => {
    const f = await fixture({ pending: true });
    const { tenantId } = f;
    mockExchange();
    await expect(f.admin.action(oauth.startOAuth, { tenantId })).rejects.toThrow(/Cannot connect Calendly/);
    expect(await f.connection()).toBeNull();
    await f.owner.action(oauth.startOAuth, { tenantId });
    await expect(f.admin.action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" })).rejects.toThrow(
      /Cannot connect Calendly/,
    );
    await f.owner.action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" });
    expect(await f.tenant()).toMatchObject({
      status: "active",
      bookingProvider: "calendly",
      onboardingCompletedAt: NOW,
    });
    await f.t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("binds the verifier to its initiator and rejects a replaced or expired verifier", async () => {
    const f = await fixture({ existing: true });
    const fetch = mockFetch();
    const { tenantId } = f;
    await f.owner.mutation(sessions.storePkceVerifier, { tenantId, pkceVerifier: "first" });
    await expect(f.admin.action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" })).rejects.toThrow(
      /No PKCE verifier/,
    );
    await expect(f.admin.mutation(sessions.finishOAuth, { tenantId, ...grant("first") })).rejects.toThrow(
      /Calendly connection changed/,
    );

    await f.owner.mutation(sessions.storePkceVerifier, { tenantId, pkceVerifier: "latest" });
    await expect(f.owner.mutation(sessions.finishOAuth, { tenantId, ...grant("first") })).rejects.toThrow(
      /Calendly connection changed/,
    );
    vi.setSystemTime(NOW + 15 * 60_000);
    await expect(f.owner.action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" })).rejects.toThrow(
      /No PKCE verifier/,
    );
    await expect(f.owner.mutation(sessions.finishOAuth, { tenantId, ...grant("latest") })).rejects.toThrow(
      /Calendly connection changed/,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(await f.connection()).toMatchObject({
      connectionStatus: "connected",
      calendlyRefreshToken: "old-refresh",
    });
  });

  it("preserves the existing Calendly grant and webhook when a reconnect returns another organization", async () => {
    const f = await fixture({ existing: true });
    const { tenantId } = f;
    const otherOrganization = `${CALENDLY}/organizations/other`;
    const fetch = mockExchange({ organization: otherOrganization });
    await f.admin.mutation(sessions.storePkceVerifier, { tenantId, pkceVerifier: "reconnect" });
    const before = await f.connection();
    await expect(f.admin.action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" })).rejects.toThrow(
      /Reconnect the same Calendly organization/,
    );
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([TOKEN_URL, `${CALENDLY}/users/me`]);
    await expect(
      f.admin.mutation(sessions.finishOAuth, { tenantId, ...grant("reconnect", otherOrganization) }),
    ).rejects.toThrow(/Calendly connection changed/);
    expect(await f.connection()).toEqual(before);
  });

  it("stops provisioning when the workspace is suspended during the token exchange", async () => {
    const f = await fixture({ existing: true });
    const { tenantId } = f;
    await f.admin.action(oauth.startOAuth, { tenantId });
    const before = await f.connection();
    const fetch = mockExchange({
      onToken: () => f.t.run(({ db }) => db.patch("tenants", tenantId, { status: "suspended" })),
    });
    await expect(f.admin.action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" })).rejects.toThrow(
      /Cannot connect Calendly|No PKCE verifier/,
    );
    expect(fetch.mock.calls.map(([url]) => url)).not.toContain(`${CALENDLY}/webhook_subscriptions`);
    expect(await f.connection()).toEqual(before);
    expect(await f.tenant()).toMatchObject({ status: "suspended", bookingProvider: "calvana" });
  });

  it("refuses both OAuth entry points for signed-out, closer and cross-organization callers", async () => {
    const f = await fixture();
    const fetch = mockFetch();
    const { tenantId } = f;
    for (const [caller, message] of [
      [f.t, /Not authenticated/],
      [f.closer, /Insufficient permissions/],
      [f.outsider, /Not authorized/],
      [f.changedOrg, /Not authorized/],
    ] as const) {
      await expect(caller.action(oauth.startOAuth, { tenantId })).rejects.toThrow(message);
      await expect(caller.action(oauth.exchangeCodeAndProvision, { tenantId, code: "code" })).rejects.toThrow(
        message,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(await f.connection()).toBeNull();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("Readiness for switching back to Calendly", () => {
  it("keeps a delivery gap visible after repair until an admin checks the invitations", async () => {
    const f = await fixture({ existing: true });
    const { tenantId, t } = f;
    const { startedAt } = await t.mutation(internal.calendly.webhookSetupMutations.reserveRepair, {
      tenantId,
      accessToken: "old-access",
      organizationUri: ORGANIZATION,
    });
    await t.mutation(internal.calendly.webhookSetupMutations.storeWebhookAndActivate, {
      tenantId,
      startedAt,
      webhookUri: WEBHOOK,
      webhookSecret: "current-secret",
    });
    const status = () => f.admin.query(api.calvana.settings.status, {});
    expect((await status()).calendly.deliveryGapAt).toBe(NOW);
    const resolve = api.calvana.settings.reviewCalendlyGap;
    await expect(f.closer.mutation(resolve, { detectedAt: NOW })).rejects.toThrow();
    await expect(f.admin.mutation(resolve, { detectedAt: NOW })).rejects.toThrow("Verify");
    await t.mutation(internal.calendly.healthCheckMutations.recordSwitchCheck, {
      tenantId,
      accessToken: "old-access",
      webhookUri: WEBHOOK,
      verified: true,
    });
    await expect(f.admin.mutation(resolve, { detectedAt: NOW - 1 })).rejects.toThrow("Verify");
    await f.admin.mutation(resolve, { detectedAt: NOW });
    expect((await status()).calendly.deliveryGapAt).toBeUndefined();
  });

  it("requires a live matching subscription and clears a previous verification after a failure", async () => {
    const f = await fixture({ existing: true });
    const grant = (await f.connection())!;
    await f.t.run(({ db }) =>
      db.patch("tenantCalendlyConnections", grant._id, { calendlyTokenExpiresAt: NOW + 3_600_000 }),
    );
    const verify = api.calendly.healthCheck.verifyForSwitch;
    const callback = `https://convex.example.com/webhooks/calendly?tenantId=${f.tenantId}`;
    const active = { uri: WEBHOOK, callback_url: callback, state: "active" };
    let reply = active;
    const fetch = mockFetch((url) => {
      expect(url).toBe(WEBHOOK);
      return Response.json({ resource: reply });
    });
    await expect(f.closer.action(verify, {})).rejects.toThrow(/Insufficient permissions/);
    expect(fetch).not.toHaveBeenCalled();
    await f.admin.action(verify, {});
    expect((await f.connection())?.lastWebhookVerifiedAt).toBe(NOW);
    for (reply of [
      { ...active, state: "disabled" },
      { ...active, callback_url: callback + "-other" },
    ]) {
      await expect(f.admin.action(verify, {})).rejects.toThrow(/Check Calendly/);
      expect((await f.connection())?.lastWebhookVerifiedAt).toBeUndefined();
    }
    expect(await f.tenant()).toMatchObject({ status: "active", bookingProvider: "calvana" });
  });

  it("waits for webhook setup and token refresh before taking the final teardown snapshot", async () => {
    const f = await fixture({ existing: true });
    const grant = (await f.connection())!;
    const { tenantId } = f;
    const suspend = internal.admin.tenantsMutations.suspendTenantForTeardown;
    const retire = () => f.t.mutation(suspend, { tenantId, deletedWebhookUri: WEBHOOK });
    const repair = internal.calendly.webhookSetupMutations.reserveRepair;
    const args = { tenantId, accessToken: "old-access", organizationUri: ORGANIZATION };
    const { startedAt } = await f.t.mutation(repair, args);
    await expect(retire()).rejects.toThrow(/in progress/);
    await f.t.mutation(internal.calendly.webhookSetupMutations.storeWebhookAndActivate, {
      tenantId,
      startedAt,
      webhookUri: WEBHOOK,
      webhookSecret: "current-secret",
    });
    await f.t.run(({ db }) =>
      db.patch("tenantCalendlyConnections", grant._id, { calendlyRefreshLockUntil: NOW + 30000 }),
    );
    await expect(retire()).rejects.toThrow(/in progress/);
    vi.setSystemTime(NOW + 30001);
    await expect(f.t.mutation(suspend, { tenantId, deletedWebhookUri: "another-endpoint" })).rejects.toThrow(
      /in progress/,
    );
    await retire();
    expect((await f.connection())?.calendlyWebhookUri).toBeUndefined();
    await expect(f.t.mutation(repair, args)).rejects.toThrow(/setup changed/);
    await f.t.mutation(suspend, { tenantId });
    expect((await f.tenant())?.status).toBe("suspended");
  });
});

describe("Calendly token refresh after a switch", () => {
  it.each([
    { name: "a revoked token", response: () => Response.json({ error: "invalid_grant" }, { status: 400 }) },
    { name: "rotated tokens", response: () => Response.json(tokens("obsolete")) },
  ])(
    "preserves a new grant and its refresh lease when an old request returns $name",
    async ({ response }) => {
      const f = await fixture({ existing: true });
      const { tenantId } = f;
      const oldStarted = deferred<void>();
      const oldResponse = deferred<Response>();
      const newStarted = deferred<void>();
      const newResponse = deferred<Response>();
      const fetch = mockFetch((url, init) => {
        expect(url).toBe(TOKEN_URL);
        const refreshToken = new URLSearchParams(String(init?.body)).get("refresh_token");
        if (refreshToken === "old-refresh") {
          oldStarted.resolve();
          return oldResponse.promise;
        }
        expect(refreshToken).toBe("new-refresh");
        expect(fetch).toHaveBeenCalledTimes(2);
        newStarted.resolve();
        return newResponse.promise;
      });
      const refresh = () => f.t.action(internal.calendly.tokens.refreshTenantToken, { tenantId });
      const oldAttempt = refresh();
      const delayedResponse = response();
      let newAttempt: ReturnType<typeof refresh> | undefined;
      try {
        await Promise.race([oldStarted.promise, oldAttempt]);
        await f.owner.mutation(sessions.storePkceVerifier, { tenantId, pkceVerifier: "reconnect" });
        await f.owner.mutation(sessions.finishOAuth, { tenantId, ...grant("reconnect") });
        vi.setSystemTime(NOW + 1);
        newAttempt = refresh();
        await Promise.race([newStarted.promise, newAttempt]);
        expect(fetch).toHaveBeenCalledTimes(2);
        const before = await f.connection();
        expect(before?.calendlyRefreshLockUntil).toBeGreaterThan(Date.now());

        oldResponse.resolve(delayedResponse);
        await Promise.allSettled([oldAttempt]);
        expect(await f.connection()).toEqual(before);
        await expect(refresh()).resolves.toMatchObject({ refreshed: false, reason: "lock_held" });
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        oldResponse.resolve(delayedResponse);
        newResponse.resolve(Response.json(tokens("current")));
        await Promise.allSettled([oldAttempt, newAttempt]);
      }
      await expect(newAttempt).resolves.toMatchObject({ refreshed: true, accessToken: "current-access" });
      expect(await f.connection()).toMatchObject({
        connectionStatus: "connected",
        calendlyRefreshToken: "current-refresh",
      });
      expect((await f.connection())?.calendlyRefreshLockUntil).toBeUndefined();
      expect(await f.tenant()).toMatchObject({ status: "active", bookingProvider: "calvana" });
    },
  );

  it("runs the token job only for tenants that still have a Calendly grant", async () => {
    const f = await fixture({ existing: true });
    const fetch = mockFetch((url) => {
      expect(url).toBe(TOKEN_URL);
      return Response.json(tokens("rotated"));
    });
    await f.t.action(internal.calendly.tokens.refreshAllTokens, {});
    await f.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await f.connection()).toMatchObject({ calendlyRefreshToken: "rotated-refresh" });
    expect(await f.tenant(f.otherId)).toMatchObject({ status: "active", bookingProvider: "calvana" });
    expect(await f.connection(f.otherId)).toBeNull();
  });
});
