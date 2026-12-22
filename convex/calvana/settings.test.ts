import { registerComponents } from "../../tests/bookingHarness";
import { createHmac } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { requireNewBooking } from "../lib/bookingProvider";
import { SYSTEM_ADMIN_ORG_ID } from "../lib/constants";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { open } from "./api";
import { readCatalog } from "./catalog";
import { inspectCatalog } from "./connections";
import { approvalReview, compareApproval } from "./approvalReview";
import { approvedRoutes, rosterAllowsOriginal } from "./routeHistory";
import { inspectionStamp } from "./rosterRefresh";
import type { BookingProvider, Mappings } from "./schema";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const SITE = "https://test.convex.site";
const KEY = "calvana_fixture_key";
const REPLACEMENT_KEY = "calvana_fixture_replacement";
const WORKSPACE = "wsp_test";
const { settings, connections, analytics } = api.calvana;

vi.mock("../lib/constants", () => ({ SYSTEM_ADMIN_ORG_ID: "org_system" }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("CONVEX_SITE_URL", SITE);
  vi.stubEnv("CALVANA_TOKEN_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("WORKOS_API_KEY", "sk_test");
  vi.stubEnv("WORKOS_WEBHOOK_SECRET", "whsec_test");
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("keeps calendar policy aligned with sorted members only for complete observations", async () => {
  const complete = {
    id: "cal_all", name: "All", active: true, duration_minutes: 30, health: null,
    hosts: [{ member: { id: "mem_z" }, cap: 4 }, { member: { id: "mem_a" }, cap: 1 }],
    host_assignment: "round_robin", form_id: null, buffer_before_minutes: 5, buffer_after_minutes: 10,
    minimum_notice_minutes: 0, booking_window_days: 14,
  };
  const { calendars } = await readCatalog(async (path) => ({
    has_more: false, next_cursor: null, data: path === "/calendars" ? [
      complete, { ...complete, id: "cal_legacy", form_id: undefined },
      { ...complete, id: "cal_partial", hosts: [{ member: { id: "mem_a" } }] },
      { ...complete, id: "cal_repeat", hosts: [complete.hosts[0], complete.hosts[0]] },
    ] : [],
  }));
  expect(calendars[0]).toMatchObject({
    hosts: ["mem_a", "mem_z"],
    policy: { assignment: "round_robin", formId: null, bufferBefore: 5, bufferAfter: 10,
      minimumNotice: 0, windowDays: 14, capacities: [1, 4] },
  });
  expect(calendars.slice(1).every((c) => c.policy === undefined)).toBe(true);
});

function fakeCalvana({ loseCreationResponse = false, rollKey = false, disappearOnDelete = false } = {}) {
  const workspace = { id: WORKSPACE, name: "Sales", timezone: "UTC" };
  const form = {
    id: "frm_strategy",
    name: "Strategy",
    live: true,
    booking_link: "https://calvana.com/book/sales/strategy",
    calendar_ids: ["cal_primary", "cal_secondary"],
    updated_at: new Date(NOW).toISOString(),
    questions: [],
  };
  type Endpoint = { id: string; url: string; secret: string; enabled: boolean; ownerAuthorization: string };
  const endpoints: Endpoint[] = [];
  const deleted = new Set<string>();
  const creations = new Map<string, { index: number; body: string }>();
  const scopes = { submissionsRead: true };
  let keyRolled = false;
  const list = (data: unknown[] = []) => Response.json({ data, has_more: false, next_cursor: null });
  const notFound = () => Response.json({ code: "resource_not_found" }, { status: 404 });
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe("https://api.calvana.com");
    const headers = new Headers(init.headers);
    const authorization = headers.get("Authorization") ?? "";
    expect([`Bearer ${KEY}`, `Bearer ${REPLACEMENT_KEY}`]).toContain(authorization);
    if (rollKey && authorization === `Bearer ${REPLACEMENT_KEY}`) keyRolled = true;
    if (keyRolled && authorization === `Bearer ${KEY}`) {
      return Response.json({ code: "invalid_credentials" }, { status: 401 });
    }
    const path = url.pathname;
    if (path === "/v1/workspace") return Response.json(workspace);
    if (path === "/v1/forms") return list([form]);
    if (path === "/v1/members") {
      return list(
        ["primary", "secondary"].map((name) => ({
          id: `mem_${name}`,
          name,
          email: `${name}@calvana.example`,
          active: true,
          takes_calls: true,
          pickable: true,
        })),
      );
    }
    if (path === "/v1/calendars") {
      return list(
        ["primary", "secondary"].map((name) => ({
          id: `cal_${name}`,
          name,
          active: true,
          health: { state: "operational" },
          duration_minutes: 30,
          hosts: [{ member: { id: `mem_${name}` } }],
        })),
      );
    }
    if (path === "/v1/webhook_endpoints" && init.method === "POST") {
      const body = String(init.body);
      const payload = JSON.parse(body);
      expect(payload).toMatchObject({ event_types: ["*"], filters: { changed_by: "any" } });
      expect(payload.url).toMatch(/^https:\/\/test\.convex\.site\/webhooks\/calvana\/c\//);
      const key = headers.get("Idempotency-Key");
      expect(key).toMatch(/^connect-/);
      const requestKey = `${authorization}:${key}`;
      const replay = creations.get(requestKey);
      if (replay && replay.body !== body)
        return Response.json({ code: "idempotency_key_reused" }, { status: 422 });
      const index = replay?.index ?? endpoints.length;
      const n = index + 1;
      if (!replay) {
        endpoints.push({
          id: `whe_${n}`,
          url: String(payload.url),
          secret: `whsec_${Buffer.alloc(32, n).toString("base64")}`,
          enabled: true,
          ownerAuthorization: authorization,
        });
        creations.set(requestKey, { index, body });
        if (loseCreationResponse) {
          loseCreationResponse = false;
          throw new TypeError("Connection dropped after Calvana stored the endpoint");
        }
      }
      const { id, url: callback, enabled, secret } = endpoints[index];
      return Response.json(
        {
          id,
          url: callback,
          enabled,
          secret,
          owner: { api_key_id: `key_${n}` },
          event_types: ["*"],
          filters: { calendar_ids: [], form_ids: [], changed_by: "any" },
        },
        { status: 201, headers: replay ? { "Idempotent-Replayed": "true" } : undefined },
      );
    }
    for (const [i, endpoint] of endpoints.entries()) {
      if (path === `/v1/webhook_endpoints/${endpoint.id}/test`) {
        expect(init.method).toBe("POST");
        expect(JSON.parse(String(init.body))).toEqual({ type: "booking.created" });
        expect(headers.get("Idempotency-Key")).toMatch(/^verify-/);
        return Response.json({ id: `whd_${i + 1}`, status: "pending" }, { status: 202 });
      }
      if (path === `/v1/webhook_endpoints/${endpoint.id}`) {
        if (deleted.has(endpoint.id)) return notFound();
        const ownsEndpoint =
          authorization === (keyRolled ? `Bearer ${REPLACEMENT_KEY}` : endpoint.ownerAuthorization);
        if (init.method === "PATCH" && (!init.body || init.body === "{}")) {
          return Response.json({ code: "invalid_request" }, { status: 400 });
        }
        if ((init.method === "PATCH" || init.method === "DELETE") && !ownsEndpoint) {
          return Response.json({ code: "not_endpoint_owner" }, { status: 403 });
        }
        if (init.method === "DELETE") {
          deleted.add(endpoint.id);
          return disappearOnDelete ? notFound() : new Response(null, { status: 204 });
        }
        if (init.method === "PATCH") {
          expect(JSON.parse(String(init.body))).toEqual({ enabled: false });
          endpoint.enabled = false;
        }
        return Response.json({
          id: endpoint.id,
          enabled: endpoint.enabled,
          url: ownsEndpoint ? endpoint.url : `${SITE}/***`,
          owner: { api_key_id: `key_${i + 1}` },
          event_types: ["*"],
          filters: { calendar_ids: [], form_ids: [], changed_by: "any" },
        });
      }
    }
    if (
      ["/v1/bookings", "/v1/prospects", "/v1/submissions", "/v1/events", "/v1/webhook_endpoints"].includes(
        path,
      )
    ) {
      expect(init.method).toBe("GET");
      expect(url.searchParams.get("limit")).toBe("1");
      if (path === "/v1/submissions" && !scopes.submissionsRead) {
        return Response.json(
          { code: "insufficient_scope", status: 403, detail: "Missing submissions:read" },
          {
            status: 403,
            headers: { "Content-Type": "application/problem+json" },
          },
        );
      }
      return list();
    }
    throw new Error(`Unexpected Calvana request ${init.method} ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  return { workspace, form, endpoints, fetch, scopes };
}

async function fixture(status: Doc<"tenants">["status"] = "active") {
  const t = convexTest({ schema, modules: convexTestModules, transactionLimits: true });
  registerComponents(t);
  const ids = await t.run(async ({ db }) => {
    const tenant = (org: string, status: Doc<"tenants">["status"]) =>
      db.insert("tenants", {
        companyName: org,
        contactEmail: "owner@example.com",
        workosOrgId: org,
        status,
        inviteExpiresAt: NOW + 60_000,
        createdBy: "test",
      });
    const tenantId = await tenant("org_first", status);
    const otherId = await tenant("org_other", "active");
    const user = (tenantId: Id<"tenants">, workosUserId: string, role: Doc<"users">["role"]) =>
      db.insert("users", {
        tenantId,
        workosUserId,
        email: `${workosUserId}@magnus.example`,
        role,
        isActive: true,
      });
    const ownerId = await user(tenantId, "user_owner", "tenant_master");
    await user(tenantId, "user_other_master", "tenant_master");
    const adminId = await user(tenantId, "user_admin", "tenant_admin");
    const closerId = await user(tenantId, "user_closer", "closer");
    const pendingId = await user(tenantId, "user_pending", "closer");
    await user(otherId, "user_other_admin", "tenant_admin");
    const otherCloserId = await user(otherId, "user_other_closer", "closer");
    await db.patch("tenants", tenantId, { tenantOwnerId: ownerId });
    await db.patch("users", pendingId, { invitationStatus: "pending" });
    const programId = await db.insert("tenantPrograms", {
      tenantId,
      name: "Strategy",
      normalizedName: "strategy",
      linkCode: "strategy",
      createdByUserId: ownerId,
      createdAt: NOW,
      updatedAt: NOW,
    });
    return { tenantId, ownerId, adminId, closerId, pendingId, programId, otherCloserId };
  });
  const as = (subject: string, org_id = "org_first") => t.withIdentity({ subject, org_id });
  const admin = as("user_admin");
  const mappings: Mappings = {
    hosts: [
      { memberId: "mem_primary", userId: ids.closerId },
      { memberId: "mem_secondary", userId: ids.pendingId },
    ],
    calendars: ["cal_primary", "cal_secondary"].map((calendarId) => ({
      calendarId,
      programId: ids.programId,
    })),
    forms: [{ formId: "frm_strategy", purpose: "routing", shared: true, teamIds: [] }],
    analytics: false,
  };
  async function save(next = mappings) {
    const { calvana, version } = await admin.query(settings.status, {});
    if (!calvana) throw new Error("Calvana fixture is unverified");
    return admin.mutation(settings.saveMappings, {
      checkedAt: calvana.checkedAt,
      expectedVersion: version,
      mappings: next,
    });
  }
  return {
    t,
    ...ids,
    admin,
    mappings,
    save,
    owner: as("user_owner"),
    closer: as("user_closer"),
    other: as("user_other_admin", "org_other"),
    wrongOrg: as("user_admin", "org_other"),
    otherMaster: as("user_other_master"),
    status: () => admin.query(settings.status, {}),
    connect: (apiKey = KEY) => admin.action(connections.connect, { apiKey }),
    connection: () => t.query(internal.calvana.connections.current, { tenantId: ids.tenantId }),
    activateCloser: () =>
      t.run(({ db }) => db.patch("users", ids.pendingId, { invitationStatus: "accepted" })),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Endpoint = ReturnType<typeof fakeCalvana>["endpoints"][number];

function delivery(changes: Partial<{ id: string; workspace_id: string; type: string; test: boolean }> = {}) {
  return {
    id: "evt_fixture",
    workspace_id: WORKSPACE,
    object: "event",
    api_version: "v1",
    type: "booking.created",
    test: true,
    timestamp: new Date(NOW).toISOString(),
    revision: 1,
    data: { object: { object: "booking", id: "bkg_fixture", prospect: { id: "pro_fixture", name: "Zoë" } } },
    ...changes,
  };
}

async function deliver(
  t: Fixture["t"],
  endpoint: Endpoint,
  event = delivery(),
  options: { tamper?: boolean; headerId?: string } = {},
) {
  const body = JSON.stringify(event, null, 2) + "\n";
  const id = options.headerId ?? event.id;
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(endpoint.secret.slice("whsec_".length), "base64"))
    .update(`${id}.${time}.`)
    .update(body)
    .digest("base64");
  return (
    await t.fetch(new URL(endpoint.url).pathname, {
      method: "POST",
      body: options.tamper ? body.trim() : body,
      headers: { "webhook-id": id, "webhook-timestamp": time, "webhook-signature": `v1,${signature}` },
    })
  ).status;
}

function resetCleanup(f: Fixture) {
  const args = { tenantId: f.tenantId };
  const admin = f.t.withIdentity({ subject: "user_system", org_id: SYSTEM_ADMIN_ORG_ID });
  const action = internal.calvana.connections.cleanupForReset;
  return {
    run: () => admin.action(action, args),
    suspend: () => f.t.mutation(internal.admin.tenantsMutations.suspendTenantForTeardown, args),
    rows: () =>
      f.t.run(async ({ db }) => ({
        connection: await db
          .query("calvanaConnections")
          .withIndex("by_tenantId", (q) => q.eq("tenantId", f.tenantId))
          .unique(),
        setup: await db
          .query("calvanaSetups")
          .withIndex("by_tenantId", (q) => q.eq("tenantId", f.tenantId))
          .unique(),
      })),
  };
}

function cleanupRequests(remote: ReturnType<typeof fakeCalvana>) {
  return remote.fetch.mock.calls.map(([url, init]) => ({
    path: new URL(url).pathname,
    method: init.method,
    authorization: new Headers(init.headers).get("Authorization"),
  }));
}

it("requires a system administrator for reset cleanup and skips an unconnected suspended workspace", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  const reset = resetCleanup(f);
  const action = internal.calvana.connections.cleanupForReset;
  const args = { tenantId: f.tenantId };
  await reset.suspend();

  await expect(f.t.action(action, args)).rejects.toThrow("Not authenticated");
  await expect(f.owner.action(action, args)).rejects.toThrow("Not authorized");
  await reset.run();
  expect(remote.fetch).not.toHaveBeenCalled();
});

it("verifies and deletes both registered endpoints with their own keys and accepts 404 on retry", async () => {
  const f = await fixture();
  const remote = fakeCalvana({ disappearOnDelete: true });
  const reset = resetCleanup(f);
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.connect(REPLACEMENT_KEY);
  expect(remote.endpoints).toHaveLength(2);
  const rowsBefore = await reset.rows();
  remote.fetch.mockClear();

  await expect(reset.run()).rejects.toThrow("Suspend the workspace");
  expect(remote.fetch).not.toHaveBeenCalled();
  await reset.suspend();
  await reset.run();

  const requests = cleanupRequests(remote);
  expect(requests).toHaveLength(4);
  for (const [index, endpoint] of remote.endpoints.entries()) {
    const path = `/v1/webhook_endpoints/${endpoint.id}`;
    const authorization = `Bearer ${[KEY, REPLACEMENT_KEY][index]}`;
    expect(requests.filter((request) => request.path === path)).toEqual([
      { path, method: "GET", authorization },
      { path, method: "DELETE", authorization },
    ]);
  }
  remote.fetch.mockClear();
  await reset.run();
  expect(cleanupRequests(remote)).toHaveLength(2);
  expect(cleanupRequests(remote).map((request) => request.method)).toEqual(["GET", "GET"]);
  expect(await reset.rows()).toEqual(rowsBefore);
});

it("deletes a shared endpoint once with the pending key during a key roll", async () => {
  const f = await fixture();
  const remote = fakeCalvana({ rollKey: true });
  const reset = resetCleanup(f);
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.connect(REPLACEMENT_KEY);
  const [endpoint] = remote.endpoints;
  expect(remote.endpoints).toHaveLength(1);
  expect((await reset.rows()).setup?.endpointId).toBe(endpoint.id);
  await reset.suspend();
  remote.fetch.mockClear();

  await reset.run();
  const path = `/v1/webhook_endpoints/${endpoint.id}`;
  const authorization = `Bearer ${REPLACEMENT_KEY}`;
  expect(cleanupRequests(remote)).toEqual([
    { path, method: "GET", authorization },
    { path, method: "DELETE", authorization },
  ]);
});

it("finds the exact callback after a lost endpoint creation response", async () => {
  const f = await fixture();
  const remote = fakeCalvana({ loseCreationResponse: true });
  const reset = resetCleanup(f);
  await expect(f.connect()).rejects.toThrow("network_error");
  const [endpoint] = remote.endpoints;
  const rowsBefore = await reset.rows();
  expect(rowsBefore.setup).not.toHaveProperty("endpointId");
  await reset.suspend();
  remote.fetch.mockClear();
  await expect(reset.run()).rejects.toThrow("Retry the reset shortly");
  expect(remote.fetch).not.toHaveBeenCalled();

  vi.setSystemTime(NOW + 16_000);
  remote.fetch.mockImplementationOnce(async (input) => {
    expect(new URL(input).searchParams.get("limit")).toBe("200");
    return Response.json({
      data: [
        { id: "whe_other", url: `${SITE}/webhooks/calvana/c/different` },
        { id: endpoint.id, url: endpoint.url },
      ],
      has_more: false,
      next_cursor: null,
    });
  });
  await reset.run();
  const authorization = `Bearer ${KEY}`;
  const path = `/v1/webhook_endpoints/${endpoint.id}`;
  expect(cleanupRequests(remote)).toEqual([
    { path: "/v1/webhook_endpoints", method: "GET", authorization },
    { path, method: "GET", authorization },
    { path, method: "DELETE", authorization },
  ]);
  expect(await reset.rows()).toEqual(rowsBefore);
});

it.each([
  {
    problem: "a substituted callback",
    method: "GET",
    changed: { url: `${SITE}/webhooks/calvana/c/different` },
  },
  { problem: "a substituted endpoint id", method: "GET", changed: { id: "whe_other" } },
  { problem: "a forbidden lookup", method: "GET" },
  { problem: "a forbidden deletion", method: "DELETE" },
])("rejects reset cleanup for $problem", async ({ method, changed }) => {
  const f = await fixture();
  const remote = fakeCalvana();
  const reset = resetCleanup(f);
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await reset.suspend();
  const rowsBefore = await reset.rows();
  const fetch = remote.fetch.getMockImplementation()!;
  remote.fetch.mockClear().mockImplementation(async (input, init) => {
    if (init.method !== method) return fetch(input, init);
    if (!changed) return Response.json({ code: "insufficient_scope" }, { status: 403 });
    const response = await fetch(input, init);
    return Response.json({ ...(await response.json()), ...changed });
  });

  const message = changed ? "changed Calvana webhook address" : "insufficient_scope";
  await expect(reset.run()).rejects.toThrow(message);
  expect(cleanupRequests(remote).map((request) => request.method)).toEqual(
    method === "GET" ? ["GET"] : ["GET", "DELETE"],
  );
  expect(await reset.rows()).toEqual(rowsBefore);
});

it("onboards the owner only after the signed workspace test and stores a live receipt once", async () => {
  const f = await fixture("pending_calendly");
  const remote = fakeCalvana();
  await expect(f.t.query(settings.status, {})).rejects.toThrow("Not authenticated");
  await expect(f.wrongOrg.query(settings.status, {})).rejects.toThrow("Organization mismatch");
  await expect(f.closer.action(connections.connect, { apiKey: KEY })).rejects.toThrow(
    "Insufficient permissions",
  );
  await expect(f.connect()).rejects.toThrow("This workspace cannot connect");
  await expect(f.otherMaster.action(connections.connect, { apiKey: KEY })).rejects.toThrow(
    "This workspace cannot connect",
  );
  expect(remote.fetch).not.toHaveBeenCalled();

  await f.owner.action(connections.connect, { apiKey: ` ${KEY} ` });
  const [endpoint] = remote.endpoints;
  const status = () => f.owner.query(settings.status, {});
  expect(await status()).toMatchObject({ selected: null, pending: true, version: 0, calvana: null });
  expect(await deliver(f.t, endpoint, delivery(), { tamper: true })).toBe(401);
  expect(await deliver(f.t, endpoint, delivery(), { headerId: "evt_mismatch" })).toBe(403);
  expect(await deliver(f.t, endpoint, delivery({ workspace_id: "wsp_other" }))).toBe(403);
  expect(await deliver(f.t, endpoint, delivery({ type: "booking.updated" }))).toBe(204);
  expect(await deliver(f.t, endpoint, delivery({ test: false }))).toBe(503);
  expect(await status()).toMatchObject({ selected: null, pending: true, version: 0 });
  expect(await deliver(f.t, endpoint)).toBe(204);
  expect(await deliver(f.t, endpoint)).toBe(204);
  const connectedStatus = await f.status();
  expect(connectedStatus).toMatchObject({
    selected: "calvana",
    version: 1,
    pending: false,
    calvana: { verified: true, ready: false },
  });
  expect(await f.t.run(({ db }) => db.get("tenants", f.tenantId))).toMatchObject({
    tenantOwnerId: f.ownerId,
    status: "active",
    onboardingCompletedAt: NOW,
  });
  expect(await f.t.run(({ db }) => db.query("calvanaReceipts").take(1))).toEqual([]);
  const conn = (await f.connection())!;
  expect(conn.key).not.toContain(KEY);
  expect(await open(conn, "key", conn.key)).toBe(KEY);
  expect(await open(conn, "secret", conn.secret)).toBe(endpoint.secret);
  for (const field of ["key", "secret", "routeHash"])
    expect(connectedStatus.calvana).not.toHaveProperty(field);

  const event = delivery({ id: "evt_live", test: false });
  expect(await deliver(f.t, endpoint, event)).toBe(204);
  expect(await deliver(f.t, endpoint, event)).toBe(204);
  // Leave scheduled projection work queued. This test owns HTTP receipt durability only.
  const [receipt, ...duplicates] = await f.t.run(({ db }) => db.query("calvanaReceipts").take(2));
  expect(duplicates).toEqual([]);
  expect(receipt).toMatchObject({
    tenantId: f.tenantId,
    eventId: event.id,
    subjectId: "bkg_fixture",
    state: "pending",
  });
  expect(receipt.body).not.toContain("Zoë");
  expect(JSON.parse(await open(conn, `event:${event.id}`, receipt.body!))).toEqual(event);
  expect(await f.t.run(({ db }) => db.system.query("_scheduled_functions").take(2))).toMatchObject([
    { name: "calvana/inbox:process", state: { kind: "pending" } },
  ]);
});

it.each([false, true])("keeps the newest catalog and its approval during key verification (reapproved: %s)", async (reapproved) => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  vi.setSystemTime(NOW + 1000);
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  expect(await f.connection()).toMatchObject({
    checkedAt: NOW, lastGoodCatalogAt: NOW, verifiedAt: NOW + 1000,
  });
  await f.activateCloser();
  await f.save();
  vi.setSystemTime(NOW + 2000);
  await f.connect(REPLACEMENT_KEY);
  vi.setSystemTime(NOW + 3000);
  remote.form.updated_at = new Date(Date.now()).toISOString();
  await f.admin.action(connections.refresh);
  const fresh = (await f.connection())!;
  expect(fresh.approvedAt).toBeUndefined();
  if (reapproved) await f.save();
  vi.setSystemTime(NOW + 4000);
  expect(await deliver(f.t, remote.endpoints[1])).toBe(204);
  const replacement = (await f.connection())!;
  expect(replacement).toMatchObject({
    generation: 2,
    checkedAt: NOW + 3000,
    lastGoodCatalogAt: NOW + 3000,
    verifiedAt: NOW + 4000,
    catalog: fresh.catalog,
  });
  expect(replacement.approvedAt).toBe(reapproved ? NOW + 3000 : undefined);
  if (reapproved) {
    const latest = await f.t.run(({ db }) => db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_changedAt", (q) => q.eq("tenantId", f.tenantId).eq("reason", "setup"))
      .order("desc").first());
    expect(latest?.changedAt).toBe(NOW + 3000);
    expect(latest?.invalidatedAt).toBeUndefined();
  }
});

it("isolates pending and verified workspace claims and retains the live key until replacement verification", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  await expect(f.other.action(connections.connect, { apiKey: KEY })).rejects.toThrow(
    "test is already pending",
  );
  expect(remote.endpoints).toHaveLength(1);
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await expect(f.other.action(connections.connect, { apiKey: KEY })).rejects.toThrow(
    "cannot be connected here",
  );
  expect(await f.other.query(settings.status, {})).toMatchObject({
    selected: "calendly",
    calvana: null,
    pending: false,
  });
  expect(remote.endpoints).toHaveLength(1);

  const original = (await f.connection())!;
  await f.connect(REPLACEMENT_KEY);
  await expect(f.connect(REPLACEMENT_KEY)).rejects.toThrow("test is already pending");
  expect(await f.status()).toMatchObject({ selected: "calendly", version: 1, pending: true });
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  expect(await f.connection()).toEqual(original);
  expect(remote.endpoints[0].enabled).toBe(true);
  expect(await deliver(f.t, remote.endpoints[1])).toBe(204);
  expect(await deliver(f.t, remote.endpoints[0])).toBe(404);
  const replacement = (await f.connection())!;
  expect(replacement).toMatchObject({
    generation: 2,
    endpointId: remote.endpoints[1].id,
    connectedAt: original.connectedAt,
  });
  expect(await open(replacement, "key", replacement.key)).toBe(REPLACEMENT_KEY);
  expect(await f.status()).toMatchObject({ selected: "calendly", version: 2, pending: false });

  remote.fetch.mockClear();
  await f.t.finishAllScheduledFunctions(vi.runAllTimers);
  const path = `/v1/webhook_endpoints/${original.endpointId}`;
  const authorization = `Bearer ${KEY}`;
  expect(cleanupRequests(remote)).toEqual([
    { path, method: "GET", authorization },
    { path, method: "PATCH", authorization },
  ]);
  expect(remote.endpoints.map((endpoint) => endpoint.enabled)).toEqual([false, true]);
});

it("replays webhook creation after its response is lost and still requires the signed test", async () => {
  const f = await fixture("pending_calendly");
  const remote = fakeCalvana({ loseCreationResponse: true });
  const connect = (apiKey = KEY) => f.owner.action(connections.connect, { apiKey });
  const creates = () =>
    remote.fetch.mock.calls
      .filter(([url, init]) => new URL(url).pathname === "/v1/webhook_endpoints" && init.method === "POST")
      .map(([url, init]) => ({
        url,
        body: init.body,
        key: new Headers(init.headers).get("Idempotency-Key"),
      }));

  await expect(connect()).rejects.toThrow("network_error");
  expect(remote.endpoints).toHaveLength(1);
  expect(creates()).toHaveLength(1);
  const [endpoint] = remote.endpoints;
  expect(remote.fetch.mock.calls.some(([url]) => url.endsWith("/test"))).toBe(false);
  expect(await f.owner.query(settings.status, {})).toMatchObject({
    selected: null,
    pending: false,
    calvana: null,
  });
  await expect(f.other.action(connections.connect, { apiKey: KEY })).rejects.toThrow(
    "test is already pending",
  );
  await expect(connect(REPLACEMENT_KEY)).rejects.toThrow("Retry with the same key");
  expect(creates()).toHaveLength(1);

  await connect();
  expect(creates()).toHaveLength(2);
  expect(creates()[1]).toEqual(creates()[0]);
  expect(remote.endpoints).toHaveLength(1);
  expect(
    remote.fetch.mock.calls.filter(([url]) => url.endsWith(`/webhook_endpoints/${endpoint.id}/test`)),
  ).toHaveLength(1);
  expect(await f.owner.query(settings.status, {})).toMatchObject({
    selected: null,
    pending: true,
    calvana: null,
  });
  await expect(connect()).rejects.toThrow("test is already pending");
  expect(creates()).toHaveLength(2);
  expect(await deliver(f.t, endpoint)).toBe(204);
  expect(await f.status()).toMatchObject({
    selected: "calvana",
    pending: false,
    calvana: { verified: true },
  });
  expect(await f.connection()).toMatchObject({ endpointId: endpoint.id, generation: 1 });
});

it("requires every form destination to have an assignment and an active closer from the workspace", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  for (const userId of [f.adminId, f.otherCloserId]) {
    const hosts = [f.mappings.hosts[0], { memberId: "mem_secondary", userId }];
    await expect(f.save({ ...f.mappings, hosts })).rejects.toThrow("a closer in this workspace");
  }
  await f.save({ ...f.mappings, calendars: f.mappings.calendars.slice(0, 1) });
  expect((await f.status()).calvana).toMatchObject({
    ready: false,
    issue: "Choose a program for secondary.",
  });
  const version = await f.save();
  await expect(
    f.admin.mutation(settings.select, { provider: "calvana", expectedVersion: version }),
  ).rejects.toThrow("Connect every available host on secondary");
  await f.activateCloser();
  expect((await f.status()).calvana).toMatchObject({ ready: true });
});

it("allows a mixed routing form with explicit Direct and fixed single-host destinations", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.activateCloser();
  const mixed = {
    ...f.mappings,
    calendars: [f.mappings.calendars[0], { calendarId: "cal_secondary", programId: null }],
  };
  const reports = () => f.t.run(async ({ db }) => (await db.get("tenants", f.tenantId))!.analyticsReports);
  await f.t.run(({ db }) => db.patch("tenants", f.tenantId, { analyticsReports: ["scorecard"] }));
  const version = await f.save(mixed);
  expect((await f.status()).calvana).toMatchObject({ ready: true, mappings: mixed });
  expect(await reports()).toEqual(["scorecard"]);
  await f.admin.mutation(settings.select, { provider: "calvana", expectedVersion: version });
  expect(await reports()).toEqual([]);

  await f.save({ ...mixed, forms: [{ ...mixed.forms[0], purpose: "program" }] });
  expect((await f.status()).calvana).toMatchObject({
    ready: false,
    issue: expect.stringMatching(/program.*Direct/i),
  });
  await f.save({ ...mixed, calendars: mixed.calendars.slice(0, 1) });
  expect((await f.status()).calvana).toMatchObject({ ready: false, issue: expect.stringContaining("secondary") });
});

it("rejects a pooled Direct calendar and stops offering it if an approved calendar gains a second host", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.activateCloser();
  const mixed = {
    ...f.mappings,
    calendars: [f.mappings.calendars[0], { calendarId: "cal_secondary", programId: null }],
  };
  await f.save(mixed);
  const conn = (await f.connection())!;
  await f.t.run(({ db }) => db.patch("calvanaConnections", conn._id, {
    catalog: {
      ...conn.catalog,
      calendars: conn.catalog.calendars.map((calendar) =>
        calendar.id === "cal_secondary" ? { ...calendar, hosts: ["mem_primary", "mem_secondary"] } : calendar,
      ),
    },
  }));
  expect((await f.status()).calvana).toMatchObject({
    ready: false,
    issue: expect.stringMatching(/Direct.*one host/i),
  });
  await expect(f.save(mixed)).rejects.toThrow(/Direct.*one host/i);
});

it("versions switches in both directions and rejects paused or stale booking requests", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.activateCloser();
  const version = await f.save();
  const select = (provider: BookingProvider, expectedVersion: number) =>
    f.admin.mutation(settings.select, { provider, expectedVersion });
  const pause = (paused: boolean, expectedVersion: number) =>
    f.admin.mutation(settings.pause, { paused, expectedVersion });
  const book = (provider: BookingProvider, expectedVersion: number) =>
    f.t.run((ctx) => requireNewBooking(ctx, f.tenantId, provider, expectedVersion));
  await expect(select("calvana", version - 1)).rejects.toThrow("Someone changed booking settings");
  expect(await select("calvana", version)).toBe(version + 1);
  await expect(book("calendly", version)).rejects.toThrow("Booking settings changed");
  await expect(select("calendly", version + 1)).rejects.toThrow("Connect Calendly, link a closer");
  await f.t.run(async ({ db }) => {
    await db.patch("users", f.closerId, { calendlyUserUri: "https://api.calendly.com/users/fixture" });
    await db.insert("tenantCalendlyConnections", {
      tenantId: f.tenantId,
      connectionStatus: "connected",
      calendlyRefreshToken: "fixture_refresh_token",
      calendlyWebhookSigningKey: "fixture_webhook_secret",
      calendlyWebhookUri: "https://api.calendly.com/webhook_subscriptions/fixture",
    });
    await db.insert("eventTypeConfigs", {
      tenantId: f.tenantId,
      displayName: "Strategy",
      createdAt: NOW,
      calendlyEventTypeUri: "https://api.calendly.com/event_types/fixture",
      bookingProgramId: f.programId,
      bookingBaseUrl: "https://calendly.com/sales/strategy",
    });
  });
  expect(await pause(true, version + 1)).toBe(version + 2);
  await expect(book("calvana", version + 2)).rejects.toThrow("New bookings are paused");
  await expect(pause(false, version + 1)).rejects.toThrow("Someone changed booking settings");
  await expect(select("calendly", version + 2)).rejects.toThrow("Verify the Calendly webhook");
  await f.t.run(async ({ db }) => {
    const grant = await db
      .query("tenantCalendlyConnections")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", f.tenantId))
      .unique();
    await db.patch("tenantCalendlyConnections", grant!._id, { lastWebhookVerifiedAt: Date.now() });
    await db.patch("tenantPrograms", f.programId, { archivedAt: Date.now() });
  });
  await expect(select("calendly", version + 2)).rejects.toThrow("configure a program link");
  await f.t.run(({ db }) => db.patch("tenantPrograms", f.programId, { archivedAt: undefined }));
  expect(await select("calendly", version + 2)).toBe(version + 3);
  await expect(book("calendly", version + 3)).rejects.toThrow("New bookings are paused");
  expect(await pause(false, version + 3)).toBe(version + 4);
  await expect(book("calendly", version + 3)).rejects.toThrow("Booking settings changed");
  await expect(book("calendly", version + 4)).resolves.toMatchObject({ _id: f.tenantId });
  expect(await f.status()).toMatchObject({
    selected: "calendly",
    paused: false,
    version: version + 4,
    calendly: { connected: true, ready: true },
    calvana: { verified: true, ready: true },
  });
  const history = await f.t.run(({ db }) => db.query("bookingProviderChanges").take(7));
  expect(
    history.map(({ reason, previous, selected, paused }) => [reason, previous, selected, paused]),
  ).toEqual([
    ["connection", "calendly", "calendly", false],
    ["setup", "calendly", "calendly", false],
    ["switch", "calendly", "calvana", false],
    ["pause", "calvana", "calvana", true],
    ["switch", "calvana", "calendly", true],
    ["pause", "calendly", "calendly", false],
  ]);
});

it("requires analytics opt-in and invalidates a stale catalog approval", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.activateCloser();
  const report = { input: '{"panel":"options"}' };
  await f.save();
  expect(await f.admin.query(settings.analyticsStatus)).toBeNull();
  await expect(f.admin.action(analytics.read, report)).rejects.toThrow("Enable workspace analytics");
  const approved = { ...f.mappings, analytics: true };
  const version = await f.save(approved);
  expect(await f.admin.query(settings.analyticsStatus)).toEqual({ enabled: true, timezone: "UTC" });
  expect(await f.other.query(settings.analyticsStatus)).toBeNull();
  await expect(f.closer.action(analytics.read, report)).rejects.toThrow("Insufficient permissions");

  const checkedAt = (await f.status()).calvana!.checkedAt;
  vi.setSystemTime(NOW + 1);
  remote.form.updated_at = new Date(NOW + 1).toISOString();
  await f.admin.action(connections.refresh);
  expect((await f.status()).calvana).toMatchObject({
    ready: false,
    issue: "Refresh Calvana and confirm the current forms and hosts.",
  });
  await expect(
    f.admin.mutation(settings.saveMappings, { checkedAt, expectedVersion: version, mappings: approved }),
  ).rejects.toThrow("Refresh Calvana before confirming");
  await f.save(approved);
  expect((await f.status()).calvana).toMatchObject({ ready: true });

  remote.endpoints[0].enabled = false;
  await expect(f.admin.action(connections.refresh)).rejects.toThrow("Restore the Calvana endpoint");
  expect(await f.admin.query(settings.analyticsStatus)).toBeNull();
  await expect(f.admin.action(analytics.read, report)).rejects.toThrow("Enable workspace analytics");
  expect(remote.fetch.mock.calls.some(([url]) => url.includes("/analytics/"))).toBe(false);
});

it("detects loss of submissions scope and replays retained events after access is restored", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.activateCloser();
  await f.save();
  const conn = (await f.connection())!;
  await f.t.run(({ db }) =>
    db.patch("calvanaConnections", conn._id, {
      syncCursor: "previous-tail",
      syncSince: NOW - 1,
    }),
  );
  vi.setSystemTime(NOW + 1_000);
  await f.admin.action(connections.refresh);
  expect((await f.connection())?.syncCursor).toBe("previous-tail");

  vi.setSystemTime(NOW + 2_000);
  remote.scopes.submissionsRead = false;
  await expect(f.admin.action(connections.refresh)).rejects.toThrow("insufficient_scope");
  expect(await f.connection()).toMatchObject({ error: "insufficient_scope", endpointId: conn.endpointId });
  expect((await f.status()).calvana).toMatchObject({ verified: true, ready: false });

  vi.setSystemTime(NOW + 3_000);
  remote.scopes.submissionsRead = true;
  await f.admin.action(connections.refresh);
  const repaired = await f.connection();
  expect(repaired?.error).toBeUndefined();
  expect(repaired?.syncCursor).toBeUndefined();
  expect((await f.status()).calvana).toMatchObject({ verified: true, ready: true });

  // The in-flight page observed the empty cursor before either refresh.
  await f.t.mutation(internal.calvana.sync.checkpoint, {
    tenantId: f.tenantId,
    generation: conn.generation,
    checkedAt: conn.checkedAt,
    which: "events",
    previous: conn.syncCursor,
    from: conn.connectedAt - 1,
    at: NOW + 500,
    more: false,
    next: "filtered-tail",
  });
  expect((await f.connection())?.syncCursor).toBeUndefined();

  const retained = {
    ...delivery({ id: "evt_retained", type: "submission.completed", test: false }),
    timestamp: new Date(NOW + 2_500).toISOString(),
    data: { object: { object: "submission", id: "sub_retained", status: "completed" } },
  };
  remote.fetch.mockImplementationOnce(async (input, init) => {
    const url = new URL(input);
    expect(init.method).toBe("GET");
    expect(url.pathname).toBe("/v1/events");
    expect(url.searchParams.has("cursor")).toBe(false);
    expect(Date.parse(url.searchParams.get("created_after") ?? "")).toBeLessThan(
      Date.parse(retained.timestamp),
    );
    return Response.json({ data: [retained], has_more: true, next_cursor: "replayed" });
  });
  await f.t.action(internal.calvana.sync.pull, { tenantId: f.tenantId });
  expect(await f.t.run(({ db }) => db.query("calvanaReceipts").take(2))).toMatchObject([
    { eventId: retained.id, type: retained.type, subjectId: "sub_retained", fromLog: true },
  ]);
  expect((await f.connection())?.syncCursor).toBe("replayed");
});

const refreshCheckpoint = {
  syncCursor: "event-tail",
  syncSince: NOW - 5,
  snapshotCursor: "snapshot-tail",
  snapshotSince: NOW - 4,
  snapshotStartedAt: NOW - 3,
};
const reserveName = getFunctionName(internal.calvana.api.reserve);
const updateCatalogName = getFunctionName(internal.calvana.connections.updateCatalog);
const cooldownName = getFunctionName(internal.calvana.api.waitUntilReset);

async function refreshFixture() {
  const f = await fixture();
  const remote = fakeCalvana();
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.activateCloser();
  await f.save();
  const conn = (await f.connection())!;
  await f.t.run(({ db }) => db.patch("calvanaConnections", conn._id, refreshCheckpoint));
  vi.setSystemTime(NOW + 1000);
  remote.fetch.mockClear();
  return { f, remote, conn: { ...conn, ...refreshCheckpoint } };
}

async function rosterInspectionFixture() {
  const { f, remote } = await refreshFixture();
  const { version } = await f.status();
  await f.admin.mutation(settings.select, { provider: "calvana", expectedVersion: version });
  const provider = remote.fetch.getMockImplementation()!;
  const state = {
    hosts: ["mem_primary"], secondary: ["mem_secondary"], forms: 0, second: "same" as "same" | "changed" | "denied" | "interrupted",
    health: "operational", duration: 30,
  };
  remote.fetch.mockImplementation(async (input, init) => {
    const path = new URL(input).pathname;
    if (path === "/v1/forms" && ++state.forms === 2) {
      if (state.second === "denied") return Response.json(
        { code: "insufficient_scope", status: 403, detail: "Missing scope" },
        { status: 403, headers: { "Content-Type": "application/problem+json" } },
      );
      if (state.second === "interrupted") return Response.json({}, { status: 503 });
      if (state.second === "changed") remote.form.updated_at = new Date(NOW + 1_500).toISOString();
    }
    if (path !== "/v1/calendars") return provider(input, init);
    expect(init.method).toBe("GET");
    const data = ["primary", "secondary"].map((name) => ({
      id: `cal_${name}`, name, active: true, duration_minutes: state.duration,
      health: { state: name === "primary" ? state.health : "operational" },
      hosts: (name === "primary" ? state.hosts : state.secondary).map((id) => ({ member: { id }, cap: 1 })),
      host_assignment: "round_robin", form_id: remote.form.id,
      buffer_before_minutes: 5, buffer_after_minutes: 10, minimum_notice_minutes: 60, booking_window_days: 14,
    }));
    return Response.json({ data, has_more: false, next_cursor: null });
  });
  // An unchanged refresh supplies policy evidence to a legacy installation.
  await f.admin.action(connections.refresh, {});
  expect(state.forms).toBe(1);
  const prior = (await f.connection())!;
  expect(prior.approvedAt).toBe(NOW);
  state.forms = 0;
  state.hosts.push("mem_secondary");
  vi.setSystemTime(NOW + 2_000);
  remote.fetch.mockClear();
  return { f, remote, prior, state };
}

it.each(["same", "changed", "interrupted"] as const)(
  "confirms mapped forms after a potential roster update when the second read is %s",
  async (second) => {
    const { f, remote, prior, state } = await rosterInspectionFixture();
    state.second = second;
    const { version } = await f.status();
    let proof: unknown;
    await runInspection(f, prior, (runMutation) => async (ref, ...args) => {
      if (getFunctionName(ref) === updateCatalogName) proof = (args[0] as { inspection?: unknown }).inspection;
      return runMutation(ref, ...args);
    });
    const rosterPending = {
      calendarIds: ["cal_primary"], previousCheckedAt: prior.checkedAt, observedAt: NOW + 2_000, attempts: 0,
      observedAbsent: [],
    };
    expect(proof).toEqual({ version, stamp: await inspectionStamp({ ...prior, rosterPending }), forms: second });
    expect(state.forms).toBe(2);
    const current = (await f.connection())!;
    expect(current.catalog.forms[0].updatedAt).toBe(remote.form.updated_at);
    expect(remote.fetch.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(1)))
      .toHaveLength(second === "same" ? 1 : 0);
    expect(current.approvedAt).toBe(second === "changed" ? undefined : prior.approvedAt);
    expect(current.rosterPending?.calendarIds).toEqual(second === "interrupted" ? ["cal_primary"] : undefined);
  },
);

it("reads the approval and provider version together for both kinds of inspection", async () => {
  const { f, prior } = await rosterInspectionFixture();
  const { version } = await f.status();
  const admin = await f.admin.query(internal.calvana.connections.admin, {});
  const scheduled = await f.t.query(internal.calvana.connections.inspectionSource, { tenantId: f.tenantId });
  await f.save();
  expect((await f.status()).version).toBe(version + 1);
  expect(admin).toMatchObject({ current: prior, version });
  expect(scheduled).toEqual({ current: prior, version });
  expect(await f.t.query(internal.calvana.connections.inspectionSource, { tenantId: f.tenantId }))
    .toMatchObject({ current: { approvedAt: NOW + 2_000 }, version: version + 1 });
});

it("surfaces a rejected read reservation during the second forms check", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  let reservations = 0;
  await expect(runInspection(f, prior, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) === reserveName && ++reservations === 9) throw new ConvexError("Reservation rejected");
    return runMutation(ref, ...args);
  })).rejects.toThrow("Reservation rejected");
  expect(state.forms).toBe(1);
  expect(await f.connection()).toMatchObject({
    catalog: prior.catalog, checkedAt: prior.checkedAt, approvedAt: prior.approvedAt,
    rosterPending: { calendarIds: ["cal_primary"] },
  });
});

it("preserves an insufficient scope denial on the roster confirmation request", async () => {
  const { f, state } = await rosterInspectionFixture();
  state.second = "denied";
  await expect(f.admin.action(connections.refresh, {})).rejects.toThrow("insufficient_scope");
  expect((await f.connection())?.error).toBe("insufficient_scope");
  expect(state.forms).toBe(2);
});

it("avoids a second roster read when a simultaneous form edit already requires approval", async () => {
  const { f, remote, state } = await rosterInspectionFixture();
  remote.form.updated_at = new Date(NOW + 1_500).toISOString();
  await f.admin.action(connections.refresh, {});
  expect(state.forms).toBe(1);
  expect((await f.connection())?.approvedAt).toBeUndefined();
});

it("hides links affected by a pending roster and refuses a setup save from the cached catalog", async () => {
  const { f, prior } = await rosterInspectionFixture();
  await f.activateCloser();
  const before = await f.status();
  expect(before.calvana?.portalForms.map((form) => form.formId)).toEqual(["frm_strategy"]);
  const rosterPending = {
    calendarIds: ["cal_primary"], previousCheckedAt: prior.checkedAt, observedAt: Date.now(), attempts: 1,
  };
  await f.t.run(({ db }) => db.patch("calvanaConnections", prior._id, { rosterPending }));
  expect(await inspectionStamp({ ...prior, rosterPending })).not.toBe(await inspectionStamp(prior));
  const pending = await f.status();
  expect(pending.calvana).toMatchObject({
    portalForms: [], pendingCalendars: 1, approvedAt: prior.approvedAt, checkedAt: prior.checkedAt,
  });
  await expect(f.save()).rejects.toThrow("Refresh Calvana");
  expect((await f.status()).version).toBe(before.version);
  expect((await f.connection())?.mappings).toEqual(prior.mappings);
});

it("binds inspection to the reviewed setup, catalog and host changes without pinning the sync cursor", async () => {
  const { prior } = await rosterInspectionFixture();
  const stamp = await inspectionStamp(prior);
  expect(await inspectionStamp({ ...prior, lastSyncAt: NOW, syncCursor: "new" })).toBe(stamp);
  for (const different of [
    { ...prior, generation: prior.generation + 1 },
    { ...prior, checkedAt: prior.checkedAt + 1 },
    { ...prior, approvedAt: prior.approvedAt! + 1 },
    { ...prior, rosterAt: NOW + 500 },
    { ...prior, mappings: { ...prior.mappings!, analytics: true } },
    { ...prior, catalog: { ...prior.catalog, forms: [] } },
  ]) expect(await inspectionStamp(different)).not.toBe(stamp);
});

function runInspection(
  f: Fixture,
  conn: Doc<"calvanaConnections">,
  wrapMutation: (runMutation: ActionCtx["runMutation"]) => ActionCtx["runMutation"],
) {
  return f.t.action(async (ctx) => {
    const source = await ctx.runQuery(internal.calvana.connections.inspectionSource, { tenantId: conn.tenantId });
    if (!source) throw new Error("Missing Calvana inspection source");
    expect(source.current).toEqual(conn);
    return inspectCatalog({ ...ctx, runMutation: wrapMutation(ctx.runMutation) }, source.current, source.version);
  });
}

async function expectUnchangedRefresh(f: Fixture) {
  const {
    checkedAt, lastGoodCatalogAt, error, approvedAt, syncCursor, syncSince,
    snapshotCursor, snapshotSince, snapshotStartedAt,
  } = (await f.connection())!;
  expect({ checkedAt, lastGoodCatalogAt, error, approvedAt, syncCursor, syncSince,
    snapshotCursor, snapshotSince, snapshotStartedAt }).toEqual({
    checkedAt: NOW, lastGoodCatalogAt: NOW, error: undefined, approvedAt: NOW, ...refreshCheckpoint,
  });
  expect((await f.status()).calvana?.ready).toBe(true);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

it("reports a denied catalog read during initial setup without waiting for slow siblings", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  const read = remote.fetch.getMockImplementation()!;
  const slow = deferred<Response>();
  remote.fetch.mockImplementation((input, init) => {
    if (input.includes("/v1/members")) return slow.promise;
    if (input.includes("/v1/forms")) return Promise.resolve(Response.json({ code: "insufficient_scope" }, { status: 403 }));
    return read(input, init);
  });
  try {
    await expect(f.connect()).rejects.toThrow("insufficient_scope");
  } finally {
    slow.resolve(Response.json({ code: "unavailable" }, { status: 503 }));
  }
  expect(await f.connection()).toBeNull();
});

it("serializes refresh reservations while GETs and catalog paging overlap", async () => {
  const { f, remote, conn } = await refreshFixture();
  const providerFetch = remote.fetch.getMockImplementation()!;
  const workspace = deferred<Response>();
  const formsPages: (string | null)[] = [];
  remote.fetch.mockImplementation((input, init) => {
    const url = new URL(input);
    if (url.pathname === "/v1/workspace") return workspace.promise;
    if (url.pathname !== "/v1/forms") return providerFetch(input, init);
    const cursor = url.searchParams.get("cursor");
    formsPages.push(cursor);
    return Promise.resolve(Response.json({
      data: [cursor ? { ...remote.form, id: "frm_page_two" } : remote.form],
      has_more: !cursor,
      next_cursor: cursor ? null : "next-form",
    }));
  });
  let active = 0;
  let peak = 0;
  let reservations = 0;
  const result = runInspection(f, conn, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) !== reserveName) return runMutation(ref, ...args);
    reservations++;
    peak = Math.max(peak, ++active);
    try {
      return await runMutation(ref, ...args);
    } finally {
      active--;
    }
  }).then(() => null, (error: unknown) => error);
  try {
    await vi.waitFor(() => {
      expect(remote.fetch.mock.calls.some(([url]) => new URL(url).pathname === "/v1/workspace")).toBe(true);
      expect(formsPages).toEqual([null, "next-form"]);
    });
  } finally {
    workspace.resolve(Response.json(remote.workspace));
    await result;
  }
  expect(await result).toBeNull();
  expect(peak).toBe(1);
  expect(reservations).toBe(remote.fetch.mock.calls.length);
  expect((await f.connection())?.catalog.forms.map(({ id }) => id)).toEqual(["frm_strategy", "frm_page_two"]);
});

it.each([reserveName, updateCatalogName, cooldownName])(
  "keeps the verified connection and checkpoints when %s fails during refresh",
  async (failure) => {
    const { f, remote, conn } = await refreshFixture();
    const cooldown = failure === cooldownName;
    if (cooldown) {
      const providerFetch = remote.fetch.getMockImplementation()!;
      remote.fetch.mockImplementation(async (input, init) =>
        new URL(input).pathname === "/v1/bookings"
          ? Response.json({ code: "rate_limited" }, { status: 429, headers: { "Retry-After": "3" } })
          : providerFetch(input, init),
      );
    }
    let injected = 0;
    const writes: ("catalog" | "error")[] = [];
    const result = runInspection(f, conn, (runMutation) => async (ref, ...args) => {
      const name = getFunctionName(ref);
      const savesCatalog = args[0] && "catalog" in args[0];
      if (name === updateCatalogName) writes.push(savesCatalog ? "catalog" : "error");
      if (name === failure && (name !== updateCatalogName || savesCatalog)) {
        injected++;
        throw new Error("Refresh mutation failed");
      }
      return runMutation(ref, ...args);
    });
    if (cooldown) await expect(result).rejects.toThrow("Calvana is busy. Try again in 3s.");
    else await expect(result).rejects.toThrow();
    expect(injected).toBeGreaterThan(0);
    expect(writes).toEqual(failure === updateCatalogName ? ["catalog"] : []);
    await expectUnchangedRefresh(f);
  },
);

it.each([
  { problem: "disabled endpoint", transientFirst: true },
  { problem: "disabled endpoint", transientFirst: false },
  { problem: "403", transientFirst: true },
  { problem: "403", transientFirst: false },
])("persists $problem with concurrent 503 (503 first $transientFirst)", async ({
  problem, transientFirst,
}) => {
  const { f, remote, conn } = await refreshFixture();
  const transient = deferred<void>();
  const configuration = deferred<void>();
  const endpoint = problem === "disabled endpoint";
  if (endpoint) remote.endpoints[0].enabled = false;
  const target = endpoint ? "/v1/webhook_endpoints/" + conn.endpointId : "/v1/submissions";
  const providerFetch = remote.fetch.getMockImplementation()!;
  const dispatched = new Set<string>();
  remote.fetch.mockImplementation(async (input, init) => {
    const path = new URL(input).pathname;
    dispatched.add(path);
    if (path === "/v1/bookings") {
      await transient.promise;
      return Response.json({ code: "unavailable" }, { status: 503 });
    }
    if (path === target) {
      await configuration.promise;
      if (!endpoint) return Response.json({ code: "insufficient_scope" }, { status: 403 });
    }
    return providerFetch(input, init);
  });
  const result = f.admin.action(connections.refresh).then(() => null, (error: unknown) => error);
  try {
    await vi.waitFor(() => {
      expect(dispatched.has("/v1/bookings")).toBe(true);
      expect(dispatched.has(target)).toBe(true);
    });
    (transientFirst ? transient : configuration).resolve();
    await setImmediate();
  } finally {
    transient.resolve();
    configuration.resolve();
    await result;
  }
  expect(await result).toMatchObject({
    message: expect.stringContaining(endpoint ? "Restore the Calvana endpoint" : "insufficient_scope"),
  });
  expect((await f.connection())?.error).toBe(endpoint ? "configuration_changed" : "insufficient_scope");
  expect((await f.status()).calvana?.ready).toBe(false);
});

it.each(["503", "network", "malformed workspace"])("checks remaining permissions after an early %s", async (failure) => {
  const { f, remote, conn } = await refreshFixture();
  remote.scopes.submissionsRead = false;
  const providerFetch = remote.fetch.getMockImplementation()!;
  const first = deferred<void>();
  remote.fetch.mockImplementation(async (input, init) => {
    if (new URL(input).pathname !== "/v1/workspace") return providerFetch(input, init);
    first.resolve();
    if (failure === "network") throw new TypeError("Network unavailable");
    if (failure === "malformed workspace") return Response.json({});
    return Response.json({ code: "unavailable" }, { status: 503 });
  });
  let reservations = 0;
  const result = runInspection(f, conn, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) === reserveName && ++reservations === 2) {
      await first.promise;
      await setImmediate();
    }
    return runMutation(ref, ...args);
  });
  await expect(result).rejects.toThrow("insufficient_scope");
  expect((await f.connection())?.error).toBe("insufficient_scope");
  expect(remote.fetch.mock.calls.filter(([url]) => url.includes("/v1/workspace"))).toHaveLength(1);
});

it("holds sync when an in-flight scope denial follows a malformed catalog response", async () => {
  const { f, remote } = await refreshFixture();
  const providerFetch = remote.fetch.getMockImplementation()!;
  const forms = deferred<void>();
  const submissions = deferred<void>();
  remote.fetch.mockImplementation(async (input, init) => {
    const path = new URL(input).pathname;
    if (path === "/v1/forms") {
      await forms.promise;
      return Response.json({ data: [null], has_more: false, next_cursor: null });
    }
    if (path === "/v1/submissions") {
      await submissions.promise;
      return Response.json({ code: "insufficient_scope" }, { status: 403 });
    }
    return providerFetch(input, init);
  });

  const result = f.admin.action(connections.refresh).then(() => null, (error: unknown) => error);
  try {
    await vi.waitFor(() => {
      const paths = remote.fetch.mock.calls.map(([url]) => new URL(url).pathname);
      expect(paths).toEqual(expect.arrayContaining(["/v1/forms", "/v1/submissions"]));
    });
    forms.resolve();
    await setImmediate();
  } finally {
    forms.resolve();
    submissions.resolve();
    await result;
  }
  expect(await f.connection()).toMatchObject({ error: "insufficient_scope", ...refreshCheckpoint });
  expect(await result).toMatchObject({ message: expect.stringContaining("insufficient_scope") });

  remote.fetch.mockClear();
  await f.t.action(internal.calvana.sync.pull, { tenantId: f.tenantId });
  expect(remote.fetch).not.toHaveBeenCalled();
});

it.each([false, true])("stops polling during an in-flight catalog read and pending cooldown (%s)", async (exhausted) => {
  const { f, remote, conn } = await refreshFixture();
  const providerFetch = remote.fetch.getMockImplementation()!;
  const release = deferred<void>();
  const denied = deferred<void>();
  remote.fetch.mockImplementation(async (input, init) => {
    const path = new URL(input).pathname;
    if (path === "/v1/forms") await release.promise;
    if (path === "/v1/submissions") {
      if (!exhausted) denied.resolve();
      return Response.json({ code: "insufficient_scope" }, {
        status: 403, headers: exhausted ? { RateLimit: '"read";r=0;t=30' } : undefined,
      });
    }
    return providerFetch(input, init);
  });
  const inspection = runInspection(f, conn, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) === cooldownName) {
      denied.resolve();
      await release.promise;
    }
    return runMutation(ref, ...args);
  }).catch((error: unknown) => error);
  try {
    await denied.promise;
    await vi.waitFor(async () => {
      expect((await f.connection())?.error).toBe("insufficient_scope");
    });
    await f.t.action(internal.calvana.sync.pull, { tenantId: f.tenantId });
    expect(remote.fetch.mock.calls.some(([url]) => new URL(url).pathname === "/v1/events")).toBe(false);
  } finally {
    release.resolve();
    await inspection;
  }
  expect(await inspection).toMatchObject({ message: expect.stringContaining("insufficient_scope") });
});

it("retries a failed scope hold without repeating any permission probe or changing the observation time", async () => {
  const { f, remote, conn } = await refreshFixture();
  remote.scopes.submissionsRead = false;
  const attempts: number[] = [];
  const inspection = runInspection(f, conn, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) === updateCatalogName) {
      attempts.push(Date.now());
      if (attempts.length === 1) {
        vi.setSystemTime(NOW + 2_000);
        throw new Error("Interrupted hold write");
      }
    }
    return runMutation(ref, ...args);
  });
  await expect(inspection).rejects.toThrow("insufficient_scope");
  expect(attempts).toEqual([NOW + 1_000, NOW + 2_000]);
  expect(await f.connection()).toMatchObject({ checkedAt: NOW + 1_000, error: "insufficient_scope" });
  expect(remote.fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/v1/submissions")).toHaveLength(1);
});

it("requires a refresh started after the scope denial was observed, even when the denied probe started first", async () => {
  const { f, remote } = await refreshFixture();
  const providerFetch = remote.fetch.getMockImplementation()!;
  const waiting = deferred<void>();
  const respond = deferred<void>();
  let first = true;
  remote.fetch.mockImplementation(async (input, init) => {
    if (first && new URL(input).pathname === "/v1/submissions") {
      first = false;
      waiting.resolve();
      await respond.promise;
      return Response.json({ code: "insufficient_scope" }, { status: 403 });
    }
    return providerFetch(input, init);
  });
  const inspection = f.admin.action(connections.refresh).catch((error: unknown) => error);
  try {
    await waiting.promise;
    vi.setSystemTime(NOW + 2_000);
    await f.admin.action(connections.refresh);
    expect((await f.connection())?.error).toBeUndefined();
  } finally {
    vi.setSystemTime(NOW + 3_000);
    respond.resolve();
    await inspection;
  }
  expect(await inspection).toMatchObject({ message: expect.stringContaining("insufficient_scope") });
  expect(await f.connection()).toMatchObject({
    checkedAt: NOW + 3_000, lastGoodCatalogAt: NOW + 2_000, error: "insufficient_scope", ...refreshCheckpoint,
  });
  // The timestamp alone cannot order another check begun in the same millisecond.
  await expect(f.admin.action(connections.refresh)).rejects.toThrow("setup changed during the check");
  expect((await f.connection())?.error).toBe("insufficient_scope");
  vi.setSystemTime(NOW + 3_001);
  await f.admin.action(connections.refresh);
  const restored = await f.connection();
  expect(restored?.error).toBeUndefined();
  expect(restored?.syncCursor).toBeUndefined();
});

it("keeps an existing scope hold through a malformed refresh until a successful recheck rewinds sync", async () => {
  const { f, remote, conn } = await refreshFixture();
  remote.scopes.submissionsRead = false;
  await expect(f.admin.action(connections.refresh)).rejects.toThrow("insufficient_scope");
  expect(await f.connection()).toMatchObject({ error: "insufficient_scope", ...refreshCheckpoint });

  vi.setSystemTime(NOW + 2_000);
  remote.scopes.submissionsRead = true;
  const providerFetch = remote.fetch.getMockImplementation()!;
  remote.fetch.mockImplementation(async (input, init) =>
    new URL(input).pathname === "/v1/forms"
      ? Response.json({ data: [null], has_more: false, next_cursor: null })
      : providerFetch(input, init),
  );
  await expect(f.admin.action(connections.refresh)).rejects.toThrow();
  expect(await f.connection()).toMatchObject({ error: "insufficient_scope", ...refreshCheckpoint });

  remote.fetch.mockClear();
  await f.t.action(internal.calvana.sync.pull, { tenantId: f.tenantId });
  expect(remote.fetch).not.toHaveBeenCalled();

  vi.setSystemTime(NOW + 3_000);
  remote.fetch.mockImplementation(providerFetch);
  await f.admin.action(connections.refresh);
  const repaired = (await f.connection())!;
  expect(repaired.error).toBeUndefined();
  expect(repaired.syncCursor).toBeUndefined();
  expect(repaired.syncSince).toBe(conn.connectedAt - 1);
  expect(repaired.snapshotCursor).toBeUndefined();
  expect(repaired.snapshotSince).toBeUndefined();
  expect(repaired.snapshotStartedAt).toBeUndefined();
  expect((await f.status()).calvana?.ready).toBe(true);
});

it.each(["catalog", "credentials"])("fails closed on malformed Calvana %s", async (malformed) => {
  const { f, remote, conn } = await refreshFixture();
  if (malformed === "catalog") {
    const providerFetch = remote.fetch.getMockImplementation()!;
    remote.fetch.mockImplementation(async (input, init) =>
      new URL(input).pathname === "/v1/forms"
        ? Response.json({ data: [null], has_more: false, next_cursor: null })
        : providerFetch(input, init),
    );
  } else {
    await f.t.run(({ db }) => db.patch("calvanaConnections", conn._id, { key: "malformed-fixture" }));
  }
  await expect(f.admin.action(connections.refresh)).rejects.toThrow();
  expect((await f.connection())?.error).toBe("configuration_changed");
  expect((await f.status()).calvana?.ready).toBe(false);
});

it("fences a pending signed callback when its tenant is suspended", async () => {
  const f = await fixture("pending_calendly");
  const remote = fakeCalvana();
  await f.owner.action(connections.connect, { apiKey: KEY });
  await f.t.run(({ db }) => db.patch("tenants", f.tenantId, { status: "suspended" }));
  remote.fetch.mockClear();
  await expect(f.owner.action(connections.connect, { apiKey: KEY })).rejects.toThrow(
    "This workspace cannot connect",
  );
  await expect(f.owner.query(settings.analyticsStatus)).rejects.toThrow("Workspace unavailable");
  await expect(f.owner.mutation(settings.pause, { paused: true, expectedVersion: 0 })).rejects.toThrow(
    "This workspace cannot connect",
  );
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  expect(remote.fetch).not.toHaveBeenCalled();
  const { tenant, connected, changes } = await f.t.run(async ({ db }) => ({
    tenant: await db.get("tenants", f.tenantId),
    connected: await db.query("calvanaConnections").first(),
    changes: await db.query("bookingProviderChanges").first(),
  }));
  expect(tenant?.status).toBe("suspended");
  expect(connected).toBeNull();
  expect(changes).toBeNull();
});

it.each(["remove", "demote"] as const)(
  "releases a Calvana host on %s and requires a new confirmation after returning",
  async (action) => {
    const f = await fixture();
    const remote = fakeCalvana();
    await f.connect();
    expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
    await f.activateCloser();
    const version = await f.save();
    const users = internal.workos.userMutations;
    if (action === "remove") {
      await f.t.mutation(users.removeUser, { userId: f.closerId });
      await f.t.mutation(users.reactivateUser, { userId: f.closerId, actorUserId: f.adminId });
    } else {
      await f.t.mutation(users.updateRole, { userId: f.closerId, role: "lead_generator" });
      await f.t.mutation(users.updateRole, { userId: f.closerId, role: "closer" });
    }
    const status = await f.status();
    expect(status.version).toBeGreaterThan(version);
    expect(status.calvana?.ready).toBe(false);
    expect(status.calvana?.mappings?.hosts).toEqual([f.mappings.hosts[1]]);
    await expect(
      f.admin.mutation(settings.saveMappings, {
        expectedVersion: version,
        checkedAt: status.calvana!.checkedAt,
        mappings: f.mappings,
      }),
    ).rejects.toThrow("changed");
    await f.save();
    expect((await f.status()).calvana?.ready).toBe(true);
  },
);

it("does not revert a Calvana activation or a newer provisioning attempt after a stale Calendly scan", async () => {
  const f = await fixture("provisioning_webhooks");
  const startedAt = NOW - 60 * 60_000;
  const connection = await f.t.run(({ db }) =>
    db.insert("tenantCalendlyConnections", {
      tenantId: f.tenantId,
      webhookProvisioningStartedAt: startedAt,
    }),
  );
  const jobs = internal.calendly.healthCheckMutations;
  expect(await f.t.query(jobs.listStuckProvisioningTenants, {})).toMatchObject([
    { tenantId: f.tenantId, startedAt },
  ]);
  const args = { tenantId: f.tenantId, startedAt };
  await f.t.run(({ db }) =>
    db.patch("tenantCalendlyConnections", connection, { webhookProvisioningStartedAt: startedAt + 1 }),
  );
  expect(await f.t.mutation(jobs.revertIfStillStuck, args)).toBe(false);
  expect(await f.t.mutation(jobs.revertIfStillStuck, { ...args, startedAt: startedAt + 1 })).toBe(true);
  const remote = fakeCalvana();
  await f.owner.action(connections.connect, { apiKey: KEY });
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  expect(await f.t.mutation(jobs.revertIfStillStuck, args)).toBe(false);
  expect(await f.t.run(({ db }) => db.get("tenants", f.tenantId))).toMatchObject({
    status: "active",
    bookingProvider: "calvana",
  });
});

it("shows the recorded cutoff before approval when a form edit leaves its routes unchanged", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  expect((await f.status()).calvana).toBeNull();
  await f.connect();
  expect((await f.status()).calvana).toBeNull();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  expect((await f.status()).calvana).not.toHaveProperty("approvalReview");

  await f.activateCloser();
  const editedAt = NOW + 500;
  const checkedAt = NOW + 1_000;
  const approvedAt = NOW + 2_000;
  remote.form.updated_at = new Date(editedAt).toISOString();
  remote.form.calendar_ids.reverse();
  const started = deferred<void>();
  const finish = deferred<void>();
  const providerFetch = remote.fetch.getMockImplementation()!;
  remote.fetch.mockImplementation(async (input, init) => {
    if (new URL(input).pathname === "/v1/forms") {
      started.resolve();
      await finish.promise;
    }
    return providerFetch(input, init);
  });

  vi.setSystemTime(checkedAt);
  const refresh = f.admin.action(connections.refresh);
  let version: number;
  try {
    await Promise.race([started.promise, refresh]);
    vi.setSystemTime(approvedAt);
    version = await f.save();
    const approved = (await f.status()).calvana;
    expect(approved).toMatchObject({ approvedAt, ready: true });
    expect(approved).not.toHaveProperty("approvalReview");
  } finally {
    finish.resolve();
    await refresh;
  }

  const current = (await f.connection())!;
  const readState = () => f.t.run(async ({ db }) => ({
    connection: await db.get("calvanaConnections", current._id),
    tenant: await db.get("tenants", f.tenantId),
    history: await db.query("bookingProviderChanges").take(10),
    budgets: await db.query("calvanaBudgets").take(10),
    scheduled: await db.system.query("_scheduled_functions").take(10),
  }));
  const before = await readState();
  remote.fetch.mockClear();

  const { calvana, selected } = await f.status();
  expect(selected).toBe("calendly");
  expect(calvana).toMatchObject({ checkedAt, ready: false, mappings: f.mappings });
  expect(calvana?.approvedAt).toBeUndefined();
  expect(calvana?.approvalReview).toEqual({
    state: "compared",
    approvedAt,
    cutoff: NOW,
    checkedAt,
    expiresAt: checkedAt + 20 * 60_000,
    mappings: "same",
    routes: "same",
    forms: 1,
    calendars: 2,
    groups: [],
    edits: [{ index: 0, at: editedAt }],
    omittedGroups: 0,
    omittedEdges: 0,
    omittedEdits: 0,
  });
  expect((await f.owner.query(settings.status, {})).calvana?.approvalReview).toEqual(calvana?.approvalReview);
  expect((await f.other.query(settings.status, {})).calvana).toBeNull();
  await expect(f.closer.query(settings.status, {})).rejects.toThrow("Insufficient permissions");
  await expect(f.wrongOrg.query(settings.status, {})).rejects.toThrow("Organization mismatch");
  await expect(f.t.query(settings.status, {})).rejects.toThrow("Not authenticated");
  expect(remote.fetch).not.toHaveBeenCalled();
  expect(await readState()).toEqual(before);

  await f.t.run(({ db }) => db.patch("tenants", f.tenantId, { status: "calendly_disconnected" }));
  expect((await f.status()).calvana).not.toHaveProperty("approvalReview");
  await f.t.run(({ db }) => db.patch("tenants", f.tenantId, { status: "active" }));

  await expect(
    f.admin.mutation(settings.saveMappings, { checkedAt: NOW, expectedVersion: version, mappings: f.mappings }),
  ).rejects.toThrow("Refresh Calvana before confirming");
  vi.setSystemTime(NOW + 3_000);
  await expect(f.save()).resolves.toBe(version + 1);
  const reapproved = (await f.status()).calvana;
  expect(reapproved).toMatchObject({ ready: true, approvedAt: NOW + 3_000 });
  expect(reapproved).not.toHaveProperty("approvalReview");
});

it("uses the replacement catalog for an equal-count host swap outside forms at the same check time", async () => {
  const f = await fixture();
  const remote = fakeCalvana();
  remote.form.calendar_ids = ["cal_primary"];
  await f.connect();
  expect(await deliver(f.t, remote.endpoints[0])).toBe(204);
  await f.activateCloser();
  const approvedAt = NOW + 1_000;
  vi.setSystemTime(approvedAt);
  await f.save();

  const checkedAt = NOW + 2_000;
  vi.setSystemTime(checkedAt);
  remote.form.updated_at = new Date(checkedAt).toISOString();
  await f.admin.action(connections.refresh);
  const first = await f.status();
  expect(first.calvana?.approvalReview).toMatchObject({ state: "compared", routes: "same" });

  const label = "<private-provider-label>".repeat(1_000);
  remote.form.name = label;
  remote.form.booking_link = "https://calvana.com/book/private-workspace/private-form";
  const providerFetch = remote.fetch.getMockImplementation()!;
  remote.fetch.mockImplementation(async (input, init) => {
    const response = await providerFetch(input, init);
    const path = new URL(input).pathname;
    if (path === "/v1/members") {
      const page = await response.json();
      page.data.reverse();
      return Response.json(page);
    }
    if (path === "/v1/calendars") {
      const page = await response.json();
      const [primary, secondary] = page.data;
      return Response.json({
        ...page,
        data: [{ ...secondary, name: label, hosts: primary.hosts }, primary],
      });
    }
    return response;
  });
  await f.admin.action(connections.refresh);

  remote.fetch.mockClear();
  const second = await f.status();
  expect(second.version).toBe(first.version);
  expect(second.calvana).toMatchObject({
    checkedAt,
    generation: first.calvana?.generation,
    catalog: {
      forms: [{ name: label, url: remote.form.booking_link, calendars: ["cal_primary"] }],
      calendars: [
        { id: "cal_secondary", name: label, hosts: ["mem_primary"] },
        { id: "cal_primary", hosts: ["mem_primary"] },
      ],
      members: [
        { id: "mem_secondary", email: "secondary@calvana.example" },
        { id: "mem_primary", email: "primary@calvana.example" },
      ],
    },
  });
  expect(second.calvana?.approvalReview).toBeDefined();
  expect(JSON.parse(JSON.stringify(second.calvana?.approvalReview))).toEqual({
    state: "compared",
    approvedAt,
    cutoff: NOW,
    checkedAt,
    expiresAt: checkedAt + 20 * 60_000,
    mappings: "same",
    routes: "changed",
    forms: 1,
    calendars: 2,
    groups: [{ kind: "calendar", index: 0, added: [1], removed: [0] }],
    edits: [{ index: 0, at: checkedAt }],
    omittedGroups: 0,
    omittedEdges: 0,
    omittedEdits: 0,
  });
  expect(remote.fetch).not.toHaveBeenCalled();
});

it("withholds evidence for stale or failed checks even when no setup history survives", async () => {
  const { f, remote } = await refreshFixture();
  await f.t.run(async ({ db }) => {
    const latest = await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", f.tenantId).eq("reason", "setup"))
      .first();
    await db.delete("bookingProviderChanges", latest!._id);
  });
  remote.form.updated_at = new Date(Date.now()).toISOString();
  await f.admin.action(connections.refresh);
  expect((await f.status()).calvana?.approvalReview).toEqual({ state: "unavailable" });

  vi.setSystemTime(NOW + 60 * 60_000);
  expect((await f.status()).calvana).toMatchObject({
    needsRefresh: true,
    approvalReview: { state: "stale" },
  });
  remote.endpoints[0].enabled = false;
  await expect(f.admin.action(connections.refresh)).rejects.toThrow("Restore the Calvana endpoint");
  expect((await f.status()).calvana).toMatchObject({
    checkedAt: Date.now(),
    needsRefresh: true,
    approvalReview: { state: "stale" },
  });
});

it("uses only the latest corroborated setup and accepts later key rotation within its workspace", async () => {
  const { f, remote } = await refreshFixture();
  const firstCheck = Date.now();
  remote.form.updated_at = new Date(firstCheck).toISOString();
  await f.admin.action(connections.refresh);

  const approvedAt = NOW + 2_000;
  vi.setSystemTime(approvedAt);
  const version = await f.save();
  vi.setSystemTime(NOW + 3_000);
  remote.form.updated_at = new Date(Date.now()).toISOString();
  await f.admin.action(connections.refresh);
  const [earlier, latest] = await f.t.run(({ db }) => db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", f.tenantId).eq("reason", "setup"))
    .take(2),
  );
  expect(earlier.invalidatedAt).toBe(NOW);
  expect(latest.invalidatedAt).toBe(firstCheck);

  const { _id, _creationTime, ...history } = latest;
  await f.t.run(async ({ db }) => {
    const otherAdmin = await db.query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_other_admin"))
      .unique();
    await db.insert("bookingProviderChanges", {
      ...history,
      tenantId: otherAdmin!.tenantId,
      userId: otherAdmin!._id,
      version: version + 1,
      changedAt: Date.now(),
    });
  });
  expect((await f.status()).calvana?.approvalReview).toMatchObject({
    state: "compared", approvedAt, cutoff: firstCheck,
  });

  const failures = [
    { name: "tied versions", row: earlier, patch: { version } },
    { name: "tied timestamps", row: earlier, patch: { changedAt: approvedAt } },
    { name: "index disagreement", row: earlier, patch: { changedAt: approvedAt + 1 } },
    { name: "version ahead of the tenant", row: latest, patch: { version: version + 1 } },
    { name: "missing cutoff", row: latest, patch: { invalidatedAt: undefined } },
    { name: "legacy row without routes", row: latest, patch: { routes: undefined } },
    { name: "wrong workspace", row: latest, patch: { routes: { ...latest.routes!, workspaceId: "wsp_other" } } },
    { name: "wrong approving user", row: latest, patch: { userId: f.ownerId } },
  ];
  for (const { name, row, patch } of failures) {
    await f.t.run(({ db }) => db.patch("bookingProviderChanges", row._id, patch));
    expect((await f.status()).calvana?.approvalReview, name).toEqual({ state: "unavailable" });
    const { version, changedAt, invalidatedAt, routes, userId } = row;
    await f.t.run(({ db }) => db.patch("bookingProviderChanges", row._id, {
      version, changedAt, invalidatedAt, routes, userId,
    }));
  }

  vi.setSystemTime(NOW + 4_000);
  await f.connect(REPLACEMENT_KEY);
  vi.setSystemTime(NOW + 5_000);
  expect(await deliver(f.t, remote.endpoints[1])).toBe(204);
  expect(await f.status()).toMatchObject({
    version: version + 1,
    calvana: {
      generation: 2,
      workspaceId: WORKSPACE,
      approvalReview: {
        state: "compared",
        approvedAt,
        cutoff: firstCheck,
        checkedAt: NOW + 4_000,
        mappings: "same",
        routes: "same",
      },
    },
  });
});

it("distinguishes equal-size destination changes, removed parents and incomplete host evidence", async () => {
  const { f, conn } = await refreshFixture();
  const { catalog } = conn;
  const [primary, secondary] = catalog.calendars;
  const [form] = catalog.forms;
  const routes = approvedRoutes(conn, f.mappings);
  const check = (change: Partial<typeof catalog>, before = routes) =>
    compareApproval({ ...catalog, ...change }, f.mappings, f.mappings, before, NOW, Date.now());
  const swap = check({ forms: [{ ...form, calendars: [secondary.id] }] },
    { ...routes, forms: [{ id: form.id, calendars: [primary.id] }] });
  expect(swap).toMatchObject({
    routes: "changed", groups: [{ kind: "form", index: 0, added: [1], removed: [0] }],
  });
  expect(check({ forms: [], calendars: [secondary] })).toMatchObject({
    routes: "changed",
    groups: [
      { kind: "form", index: null, issue: "missing" },
      { kind: "calendar", index: null, issue: "missing" },
    ],
  });
  const duplicated = { ...routes, forms: [{ id: form.id, calendars: [primary.id, primary.id] }] };
  expect(check({ forms: [] }, duplicated)).toMatchObject({
    routes: "partial", groups: [{ kind: "form", index: null, issue: "missing" }],
  });
  expect(check({ forms: [{ ...form, live: false }] })).toMatchObject({
    routes: "same", groups: [{ unpublished: true }],
  });
  expect(check({ calendars: [{ ...primary, active: false }, secondary] })).toMatchObject({
    routes: "changed", groups: [{ disabled: true }],
  });
  expect(check({ members: catalog.members.slice(1) })).toMatchObject({
    routes: "unknown", groups: [{ index: 0, unresolved: 1, removed: [] }],
  });
  expect(check({ calendars: [{ ...primary, hosts: [...primary.hosts, ...primary.hosts] }, secondary] }))
    .toMatchObject({ routes: "unknown", groups: [{ issue: "ambiguous" }] });
  expect(check({ calendars: [primary, secondary, primary] })).toMatchObject({
    routes: "unknown", groups: [{ unresolved: 1 }, { issue: "ambiguous", index: null }],
  });
  const before = { ...f.mappings, calendars: f.mappings.calendars.slice(0, 1) };
  const uncovered = approvedRoutes(conn, before);
  expect(compareApproval(catalog, before, before, uncovered, NOW, Date.now())).toMatchObject({
    routes: "unknown", groups: [{ index: 1, issue: "unrecorded" }],
  });
  expect(compareApproval({ ...catalog, calendars: [secondary] }, before, before, uncovered, NOW, Date.now()))
    .toMatchObject({ routes: "partial" });
  for (const updatedAt of ["not a date", "2026-12-11T12:00:00", "2026-02-30T12:00:00Z", new Date(NOW + 2_000).toISOString()]) {
    expect(check({ forms: [{ ...form, updatedAt }] }).edits).toEqual([{ index: 0, at: null }]);
  }
});

it("compares saved choices by identity, including explicit Direct, host unlinks and Reports", async () => {
  const { f, conn } = await refreshFixture();
  const saved = f.mappings;
  const routes = approvedRoutes(conn, saved);
  const check = (current: Partial<Mappings>, prior = saved) =>
    compareApproval(conn.catalog, { ...saved, ...current }, prior, routes, NOW, Date.now()).mappings;
  const [form] = saved.forms;
  const [primary, secondary] = saved.calendars;
  const direct = { ...saved, calendars: [{ ...primary, programId: null }, secondary] };
  expect(check({ calendars: [secondary, primary], hosts: [...saved.hosts].reverse() })).toBe("same");
  expect(check(direct)).toBe("changed");
  expect(check({ calendars: [secondary] }, direct)).toBe("changed");
  expect(check({ hosts: saved.hosts.slice(1) })).toBe("changed");
  expect(check({ analytics: true })).toBe("changed");
  expect(check({ forms: [{ ...form, purpose: "personal" }] })).toBe("changed");
  expect(check({ forms: [{ ...form, handleQuestion: "another" }] })).toBe("changed");
  expect(check({ forms: [{ ...form, shared: false }] })).toBe("changed");
  expect(check({ calendars: [primary, primary] })).toBe("unknown");
  expect(check({ hosts: saved.hosts.map(h => ({ ...h, userId: f.closerId })) })).toBe("unknown");
});

it("bounds route details and form times without discarding the overall difference", async () => {
  const { f, conn } = await refreshFixture();
  const forms = Array.from({ length: 55 }, (_, i) => ({
    ...conn.catalog.forms[0], id: `frm_${i}`, calendars: [], updatedAt: new Date(NOW + 1).toISOString(),
  }));
  const catalog = { ...conn.catalog, forms };
  const choices = { ...f.mappings, forms: forms.map(form => ({ ...f.mappings.forms[0], formId: form.id })) };
  const current = { ...catalog, forms: forms.map(form => ({
    ...form, calendars: catalog.calendars.map(cal => cal.id),
  })) };
  const routes = approvedRoutes({ ...conn, catalog }, choices);
  const comparison = compareApproval(current, choices, choices, routes, NOW, Date.now());
  expect(comparison).toMatchObject({ routes: "changed", omittedGroups: 5, omittedEdges: 10, omittedEdits: 5 });
  expect(comparison.groups).toHaveLength(50);
  expect(comparison.groups.flatMap(group => group.added)).toHaveLength(100);
  expect(comparison.edits).toHaveLength(50);
});

it("skips optional history before starting any query when transaction headroom is low", async () => {
  const { f, conn } = await refreshFixture();
  await f.t.run(async (ctx) => {
    const tenant = (await ctx.db.get("tenants", f.tenantId))!;
    const metrics = await ctx.meta.getTransactionMetrics();
    const query = vi.spyOn(ctx.db, "query");
    const measure = vi.spyOn(ctx.meta, "getTransactionMetrics");
    try {
      for (const metric of ["bytesRead", "databaseQueries", "documentsRead"] as const) {
        measure.mockResolvedValueOnce({ ...metrics, [metric]: { ...metrics[metric], remaining: 1 } });
        expect(await approvalReview(ctx, tenant, { ...conn, approvedAt: undefined })).toEqual({ state: "unavailable" });
      }
      expect(measure).toHaveBeenCalledTimes(3);
      expect(query).not.toHaveBeenCalled();
    } finally {
      measure.mockRestore();
      query.mockRestore();
    }
  });
});

it.each([false, true])("adopts an eligible host addition and reversal while paused is %s", async (paused) => {
  const { f, prior, state } = await rosterInspectionFixture();
  await f.activateCloser();
  const initial = await f.status();
  vi.setSystemTime(NOW + 1_500);
  const version = await f.admin.mutation(settings.pause, { paused, expectedVersion: initial.version });
  const otherConnectionId = await f.t.run(async ({ db }) => {
    await db.patch("tenants", f.tenantId, { analyticsReports: ["scorecard"] });
    const other = (await db.get("users", f.otherCloserId))!;
    return db.insert("calvanaConnections", {
      tenantId: other.tenantId, workspaceId: "wsp_other", generation: prior.generation,
      name: "Other workspace", timezone: "UTC", key: "unused", secret: "unused",
      endpointId: "whe_other", routeHash: "other-route",
      connectedAt: prior.connectedAt, verifiedAt: prior.verifiedAt,
      checkedAt: prior.checkedAt, catalog: prior.catalog,
    });
  });
  const readSettings = () => f.t.run(async ({ db }) => ({
    tenant: await db.get("tenants", f.tenantId),
    audit: await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_changedAt", (q) => q.eq("tenantId", f.tenantId)).take(10),
    otherConnection: await db.get("calvanaConnections", otherConnectionId),
  }));
  const rosterChanges = () => f.t.run(({ db }) => db.query("calvanaRosterChanges").take(3));
  const before = await readSettings();
  const approval = before.audit.find((row) => row.reason === "setup")!;
  const original = ["mem_primary"];
  const expanded = ["mem_primary", "mem_secondary"];
  const observed = {
    tenantId: f.tenantId, workspaceId: prior.workspaceId, generation: prior.generation,
    calendarId: "cal_primary", setupId: approval._id, setupVersion: approval.version,
  };

  const check = async (checkedAt: number, hosts: string[], rosterAt = checkedAt) => {
    state.hosts = hosts;
    state.forms = 0;
    vi.setSystemTime(checkedAt);
    await f.admin.action(connections.refresh, {});
    expect(state.forms).toBe(rosterAt === checkedAt ? 2 : 1);
    const current = (await f.connection())!;
    expect(current).toMatchObject({
      _id: prior._id, workspaceId: prior.workspaceId, generation: prior.generation,
      verifiedAt: prior.verifiedAt, approvedAt: prior.approvedAt, approvedBy: prior.approvedBy,
      checkedAt, lastGoodCatalogAt: checkedAt, rosterAt, ...refreshCheckpoint,
    });
    expect(current.mappings).toEqual(prior.mappings);
    expect(current.catalog.calendars.find((calendar) => calendar.id === "cal_primary")?.hosts).toEqual(hosts);
    expect(current.catalog.calendars.find((calendar) => calendar.id === "cal_secondary"))
      .toEqual(prior.catalog.calendars.find((calendar) => calendar.id === "cal_secondary"));
    expect(await f.status()).toMatchObject({
      selected: "calvana", paused, version,
      calvana: { ready: true, rosterAt, approvedAt: prior.approvedAt },
    });
  };

  const addedAt = NOW + 2_000;
  const unchangedAt = NOW + 3_000;
  const removedAt = NOW + 4_000;
  await check(addedAt, expanded);
  const afterAdd = await rosterChanges();
  expect(afterAdd).toMatchObject([{
    ...observed, previousHosts: original, hosts: expanded,
    previousCheckedAt: prior.checkedAt, checkedAt: addedAt, acceptedAt: addedAt,
  }]);

  await check(unchangedAt, expanded, addedAt);
  expect(await rosterChanges()).toEqual(afterAdd);

  await check(removedAt, original);
  const afterRemoval = await rosterChanges();
  expect(afterRemoval).toMatchObject([afterAdd[0], {
    ...observed, previousHosts: expanded, hosts: original,
    previousCheckedAt: unchangedAt, checkedAt: removedAt, acceptedAt: removedAt,
  }]);

  await check(NOW + 5_000, original, removedAt);
  expect(await rosterChanges()).toEqual(afterRemoval);
  expect(await readSettings()).toEqual(before);
});

it.each(["pending closer", "simultaneous form edit"] as const)(
  "requires manual approval for a roster change with a %s",
  async (reason) => {
    const { f, remote, prior } = await rosterInspectionFixture();
    if (reason === "pending closer") {
      await f.t.run(({ db }) => db.patch("users", f.pendingId, { invitationStatus: "pending" }));
    } else {
      await f.activateCloser();
      remote.form.updated_at = new Date(NOW + 1_500).toISOString();
    }
    const { version } = await f.status();

    await f.admin.action(connections.refresh, {});

    const current = (await f.connection())!;
    expect(current.approvedAt).toBeUndefined();
    expect(current.rosterAt).toBeUndefined();
    expect(current.mappings).toEqual(prior.mappings);
    expect(current.catalog.calendars.find((calendar) => calendar.id === "cal_primary")?.hosts)
      .toEqual(["mem_primary", "mem_secondary"]);
    expect(current.catalog.forms[0].updatedAt).toBe(remote.form.updated_at);
    expect(await f.status()).toMatchObject({
      version,
      calvana: {
        ready: false,
        approvalReview: { state: "compared", approvedAt: prior.approvedAt, cutoff: prior.checkedAt, mappings: "same" },
      },
    });
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(1))).toEqual([]);
  },
);

it("rejects roster refresh before provider reads after an admin loses access", async () => {
  const { f, remote, prior } = await rosterInspectionFixture();
  await f.activateCloser();
  await f.t.run(({ db }) => db.patch("users", f.adminId, { role: "closer" }));

  await expect(f.admin.action(connections.refresh, {})).rejects.toThrow("Insufficient permissions");

  expect(remote.fetch).not.toHaveBeenCalled();
  expect(await f.connection()).toEqual(prior);
  expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(1))).toEqual([]);
});

type RosterCommand = Pick<Doc<"bookingCommands">, "operation" | "state" | "calendarId"> &
  Partial<Pick<Doc<"bookingCommands">, "provider">>;

async function seedRosterCommand(
  f: Fixture,
  prior: Doc<"calvanaConnections">,
  { provider = "calvana", ...command }: RosterCommand,
) {
  const { version } = await f.status();
  const now = Date.now();
  return f.t.run(({ db }) => db.insert("bookingCommands", {
    ...command,
    tenantId: f.tenantId,
    userId: f.closerId,
    provider,
    requestId: "roster-command-fixture",
    key: "roster-command-key",
    fingerprint: "roster-command-fingerprint",
    version,
    generation: prior.generation,
    createdAt: now,
    updatedAt: now,
  }));
}

it.each([
  ["create", "sending", "cal_primary"],
  ["create", "uncertain", "cal_primary"],
  ["reschedule", "sending", "cal_primary"],
  ["reschedule", "uncertain", "cal_primary"],
  ["change_host", "sending", "cal_primary"],
  ["change_host", "uncertain", "cal_primary"],
  ["create", "sending", undefined],
  ["change_host", "uncertain", undefined],
] as const)(
  "defers a roster change while a Calvana %s is %s with calendar %s",
  async (operation, state, calendarId) => {
    const { f, prior } = await rosterInspectionFixture();
    await f.activateCloser();
    const id = await seedRosterCommand(f, prior, { operation, state, calendarId });

    await f.admin.action(connections.refresh, {});

    expect(await f.connection()).toMatchObject({
      catalog: prior.catalog,
      checkedAt: prior.checkedAt,
      lastGoodCatalogAt: prior.lastGoodCatalogAt,
      approvedAt: prior.approvedAt,
      rosterPending: { calendarIds: ["cal_primary"], previousCheckedAt: prior.checkedAt },
    });
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(1))).toEqual([]);
    expect(await f.t.run(({ db }) => db.get("bookingCommands", id))).toMatchObject({ state });
  },
);

it.each([
  { provider: "calvana", operation: "create", state: "sending", calendarId: "cal_secondary" },
  { provider: "calvana", operation: "reschedule", state: "uncertain", calendarId: "cal_secondary" },
  { provider: "calvana", operation: "create", state: "sent", calendarId: "cal_primary" },
  { provider: "calvana", operation: "create", state: "failed", calendarId: "cal_primary" },
  { provider: "calendly", operation: "create", state: "sending", calendarId: "cal_primary" },
  { provider: "calvana", operation: "confirm", state: "sending", calendarId: "cal_primary" },
  { provider: "calvana", operation: "cancel", state: "uncertain", calendarId: "cal_primary" },
] as const)(
  "adopts a roster change with a $provider $operation in $state on $calendarId",
  async (command) => {
    const { f, prior } = await rosterInspectionFixture();
    await f.activateCloser();
    await seedRosterCommand(f, prior, command);

    await f.admin.action(connections.refresh, {});

    const current = await f.connection();
    expect(current).toMatchObject({
      approvedAt: prior.approvedAt,
      checkedAt: Date.now(),
      lastGoodCatalogAt: Date.now(),
    });
    expect(current?.rosterPending).toBeUndefined();
    expect(current?.catalog.calendars.find((c) => c.id === "cal_primary")?.hosts)
      .toEqual(["mem_primary", "mem_secondary"]);
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(2))).toMatchObject([
      { calendarId: "cal_primary", previousHosts: ["mem_primary"], hosts: ["mem_primary", "mem_secondary"] },
    ]);
  },
);

it("records the roster gap when the original hosts return after an uncertain command settles", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  await f.activateCloser();
  const id = await seedRosterCommand(f, prior, {
    operation: "create", state: "uncertain", calendarId: "cal_primary",
  });
  await f.admin.action(connections.refresh, {});
  expect((await f.connection())?.rosterPending?.calendarIds).toEqual(["cal_primary"]);

  await f.t.mutation(internal.calvana.scheduling.finish, { id, state: "failed" });
  state.hosts = ["mem_primary"];
  state.forms = 0;
  const checkedAt = Date.now() + 60_000;
  vi.setSystemTime(checkedAt);
  await f.admin.action(connections.refresh, {});

  const current = await f.connection();
  expect(current).toMatchObject({
    approvedAt: prior.approvedAt,
    checkedAt,
    lastGoodCatalogAt: checkedAt,
    rosterAt: checkedAt,
  });
  expect(current?.rosterPending).toBeUndefined();
  expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(2))).toMatchObject([{
    tenantId: f.tenantId,
    workspaceId: prior.workspaceId,
    calendarId: "cal_primary",
    previousCheckedAt: prior.checkedAt,
    checkedAt,
    acceptedAt: checkedAt,
    previousHosts: ["mem_primary"],
    hosts: ["mem_primary"],
  }]);
});

it.each(["checking", "degraded"])("waits for %s health and verifies only the current pending request", async (health) => {
  const { f, prior, state, remote } = await rosterInspectionFixture();
  state.health = health;
  await f.admin.action(connections.refresh, {});
  const pending = (await f.connection())!;
  expect(pending).toMatchObject({
    approvedAt: prior.approvedAt, checkedAt: prior.checkedAt, lastGoodCatalogAt: prior.lastGoodCatalogAt,
    rosterPending: { calendarIds: ["cal_primary"], observedAt: NOW + 2_000, previousCheckedAt: prior.checkedAt, attempts: 1 },
  });
  expect(pending.rosterRecheckAt).toBeGreaterThan(Date.now());
  const recheck = () => f.t.action(internal.calvana.connections.recheckRoster, {
    tenantId: prior.tenantId, generation: prior.generation, due: pending.rosterRecheckAt!,
  });
  remote.fetch.mockClear();
  await recheck();
  expect(remote.fetch).not.toHaveBeenCalled();
  state.forms = 0;
  state.health = "operational";
  vi.setSystemTime(pending.rosterRecheckAt!);
  await recheck();
  expect(state.forms).toBe(2);
  const after = (await f.connection())!;
  expect(after.approvedAt).toBe(prior.approvedAt);
  expect(after.rosterAt).toBe(Date.now());
  expect(after.rosterPending).toBeUndefined();
  expect(after.rosterRecheckAt).toBeUndefined();
  remote.fetch.mockClear();
  await recheck();
  expect(remote.fetch).not.toHaveBeenCalled();
});

it("bounds fast roster retries and never extends freshness while the new host is being checked", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  state.health = "checking";
  for (let i = 0; i < 4; i++) {
    state.forms = 0;
    await f.admin.action(connections.refresh, {});
    const pending = (await f.connection())!;
    expect(pending.checkedAt).toBe(prior.checkedAt);
    expect(pending.lastGoodCatalogAt).toBe(prior.lastGoodCatalogAt);
    expect(pending.rosterPending?.calendarIds).toEqual(["cal_primary"]);
    if (i >= 2) expect(pending.rosterRecheckAt).toBeUndefined();
    vi.setSystemTime(Date.now() + 90_000);
  }
  vi.setSystemTime(prior.checkedAt + 20 * 60_000 + 1);
  expect((await f.status()).calvana?.ready).toBe(false);
  await f.admin.action(connections.refresh, {});
  const expired = (await f.connection())!;
  expect(expired.approvedAt).toBeUndefined();
  expect(expired.rosterPending).toBeUndefined();
});

it.each(["setup", "earlier worker", "old observation", "version"] as const)(
  "discards a stale roster result after a change to the %s and requests one fresh inspection",
  async (reason) => {
    const { f, prior, state } = await rosterInspectionFixture();
    const inspection = runInspection(f, prior, (runMutation) => async (ref, ...args) => {
      if (reason === "setup" && getFunctionName(ref) === getFunctionName(internal.calvana.connections.observeRoster))
        await f.save();
      if (getFunctionName(ref) === updateCatalogName) {
        const input = args[0] as { inspection?: { version: number }; checkedAt: number };
        if (reason === "earlier worker") delete input.inspection;
        if (reason === "old observation") vi.setSystemTime(Date.now() + 65_000);
        if (reason === "version") input.inspection!.version--;
      }
      return runMutation(ref, ...args);
    });
    await expect(inspection).rejects.toThrow("setup changed during the check");
    const unchanged = (await f.connection())!;
    expect(unchanged.approvedAt).toBe(reason === "setup" ? NOW + 2_000 : prior.approvedAt);
    expect(unchanged.checkedAt).toBe(prior.checkedAt);
    expect(unchanged.catalog).toEqual(prior.catalog);
    expect(unchanged.rosterRecheckAt).toBeGreaterThan(Date.now());
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(1))).toEqual([]);
    state.forms = 0;
    vi.setSystemTime(unchanged.rosterRecheckAt!);
    await f.t.action(internal.calvana.connections.recheckRoster, {
      tenantId: prior.tenantId, generation: prior.generation, due: unchanged.rosterRecheckAt!,
    });
    expect((await f.connection())?.rosterAt).toBe(Date.now());
  },
);

it.each(["wrong workspace", "wrong owner", "missing routes", "wrong pool", "different mapping", "tie"] as const)(
  "does not infer roster authority from setup history with %s",
  async (fault) => {
    const { f, prior } = await rosterInspectionFixture();
    await f.t.run(async ({ db }) => {
      const saved = (await db.query("bookingProviderChanges").withIndex("by_tenantId_and_reason_and_version", (q) =>
        q.eq("tenantId", f.tenantId).eq("reason", "setup")).unique())!;
      const routes = saved.routes!;
      if (fault === "tie") {
        const { _id, _creationTime, ...other } = saved;
        expect(_id && _creationTime).toBeTruthy();
        await db.insert("bookingProviderChanges", { ...other, version: other.version + 1 });
      } else if (fault === "wrong owner") await db.patch("bookingProviderChanges", saved._id, { userId: f.closerId });
      else if (fault === "different mapping") await db.patch("bookingProviderChanges", saved._id, {
        mappings: { ...saved.mappings!, analytics: !saved.mappings!.analytics },
      });
      else await db.patch("bookingProviderChanges", saved._id, {
        routes: fault === "missing routes" ? undefined : fault === "wrong workspace" ? { ...routes, workspaceId: "wsp_other" }
          : { ...routes, calendars: routes.calendars.map((c) => ({ ...c, hosts: ["mem_another"] })) },
      });
    });
    await f.admin.action(connections.refresh, {});
    const manual = (await f.connection())!;
    expect(manual.approvedAt).toBeUndefined();
    expect(manual.rosterAt).toBeUndefined();
    expect(manual.mappings).toEqual(prior.mappings);
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(1))).toEqual([]);
  },
);

it.each(["denial", "mixed edit", "rotation"] as const)(
  "retains the last good cutoff on %s after a pending change reverses",
  async (scenario) => {
    const { f, prior, state, remote } = await rosterInspectionFixture();
    state.health = "degraded";
    await f.admin.action(connections.refresh, {});
    const due = (await f.connection())!.rosterRecheckAt!;
    expect(due).toBeGreaterThan(Date.now());
    const bookedAt = Date.now() + 200;
    state.forms = 0;
    state.health = "operational";
    state.hosts = ["mem_primary"];
    vi.setSystemTime(NOW + 4_000);
    if (scenario === "rotation") {
      await f.connect(REPLACEMENT_KEY);
      expect(await deliver(f.t, remote.endpoints[1])).toBe(204);
    } else if (scenario === "denial") {
      state.second = "denied";
      await expect(f.admin.action(connections.refresh, {})).rejects.toThrow("insufficient_scope");
      expect((await f.connection())?.error).toBe("insufficient_scope");
      state.forms = 0;
      state.second = "same";
      vi.setSystemTime(NOW + 5_000);
      await f.admin.action(connections.refresh, {});
    } else {
      remote.form.updated_at = new Date(NOW + 3_000).toISOString();
      await f.admin.action(connections.refresh, {});
    }
    const expired = (await f.connection())!;
    expect(expired.rosterPending).toBeUndefined();
    expect(expired.rosterRecheckAt).toBeUndefined();
    expect(expired.approvedAt).toBeUndefined();
    expect((await f.status()).calvana?.approvalReview).toMatchObject({ cutoff: prior.checkedAt });
    vi.setSystemTime(NOW + 6_000);
    await f.save();
    const current = (await f.connection())!;
    const allows = (at: number) => f.t.run((ctx) => rosterAllowsOriginal(ctx, current, "cal_primary", "mem_primary", at));
    expect(await allows(bookedAt)).toBe(false);
    vi.setSystemTime(due);
    expect(await allows(Date.now())).toBe(true);
    remote.fetch.mockClear();
    await f.t.action(internal.calvana.connections.recheckRoster, {
      tenantId: prior.tenantId, generation: prior.generation, due,
    });
    expect(remote.fetch).not.toHaveBeenCalled();
  },
);

it("keeps the approval cutoff when the confirmation read loses scope before the first deferral", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  state.second = "denied";
  await expect(f.admin.action(connections.refresh, {})).rejects.toThrow("insufficient_scope");
  expect((await f.connection())?.approvedAt).toBeUndefined();
  state.second = "same";
  state.forms = 0;
  state.hosts = ["mem_primary"];
  vi.setSystemTime(NOW + 4_000);
  await f.admin.action(connections.refresh, {});
  expect((await f.status()).calvana?.approvalReview).toMatchObject({ cutoff: prior.checkedAt });
});

it("records all changed calendars at commit and ignores a duplicate read from the old catalog", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  state.secondary = ["mem_primary"];
  const checkedAt = Date.now();
  const acceptedAt = checkedAt + 500;
  await runInspection(f, prior, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) !== updateCatalogName) return runMutation(ref, ...args);
    vi.setSystemTime(acceptedAt);
    const first = await runMutation(ref, ...args);
    expect(await runMutation(ref, ...args)).toBe("stale");
    return first;
  });
  const changes = await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(3));
  const expected = { previousCheckedAt: prior.checkedAt, checkedAt, acceptedAt };
  expect(changes).toMatchObject([
    { ...expected, calendarId: "cal_primary", hosts: ["mem_primary", "mem_secondary"] },
    { ...expected, calendarId: "cal_secondary", hosts: ["mem_primary"] },
  ]);
  expect(await f.connection()).toMatchObject({ rosterAt: acceptedAt, checkedAt, approvedAt: prior.approvedAt });
});

it("prevents an overlapping poll from losing an observed roster reversal during form confirmation", async () => {
  const { f, prior, remote, state } = await rosterInspectionFixture();
  const provider = remote.fetch.getMockImplementation()!;
  const waiting = deferred<void>();
  const resume = deferred<void>();
  remote.fetch.mockImplementation(async (input, init) => {
    if (new URL(input).pathname === "/v1/forms" && state.forms === 1 && state.hosts.length === 2) {
      waiting.resolve();
      await resume.promise;
    }
    return provider(input, init);
  });
  const first = f.admin.action(connections.refresh, {});
  try {
    await waiting.promise;
    const checking = (await f.connection())!;
    expect(checking.rosterPending?.calendarIds).toEqual(["cal_primary"]);
    expect(await f.t.run((ctx) => rosterAllowsOriginal(ctx, checking, "cal_primary", "mem_primary", Date.now())))
      .toBe(false);
    state.hosts = ["mem_primary"];
    vi.setSystemTime(NOW + 3_000);
    await expect(f.admin.action(connections.refresh, {})).rejects.toThrow("already checking");
    expect((await f.connection())?.checkedAt).toBe(prior.checkedAt);
  } finally {
    resume.resolve();
    await first;
  }
  vi.setSystemTime(NOW + 4_000);
  state.forms = 0;
  await f.admin.action(connections.refresh, {});
  expect((await f.connection())?.approvedAt).toBe(prior.approvedAt);
  expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(3))).toMatchObject([
    { previousCheckedAt: prior.checkedAt, checkedAt: NOW + 2_000, acceptedAt: NOW + 3_000,
      hosts: ["mem_primary", "mem_secondary"] },
    { previousCheckedAt: NOW + 2_000, checkedAt: NOW + 4_000, hosts: ["mem_primary"] },
  ]);
});

it.each(["prospects", "workspace", "webhook_endpoints"] as const)(
  "keeps observed roster evidence across an interrupted %s probe and a reversal", async (endpoint) => {
    const { f, prior, remote, state } = await rosterInspectionFixture();
    const provider = remote.fetch.getMockImplementation()!;
    remote.fetch.mockImplementation(async (input, init) =>
      new URL(input).pathname.startsWith("/v1/" + endpoint) ? Response.json({}, { status: 503 }) : provider(input, init));
    await expect(f.admin.action(connections.refresh, {})).rejects.toThrow();
    expect(await f.connection()).toMatchObject({
      checkedAt: prior.checkedAt, lastGoodCatalogAt: prior.checkedAt, approvedAt: prior.approvedAt,
      rosterPending: { calendarIds: ["cal_primary"], previousCheckedAt: prior.checkedAt },
    });
    remote.fetch.mockImplementation(provider);
    state.forms = 0;
    state.hosts = ["mem_primary"];
    vi.setSystemTime(NOW + 5_000);
    await f.admin.action(connections.refresh, {});
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(2))).toMatchObject([{
      previousCheckedAt: prior.checkedAt, checkedAt: NOW + 5_000,
      previousHosts: ["mem_primary"], hosts: ["mem_primary"],
    }]);
  },
);

it("records only the host observed absent when a sibling probe fails before the roster returns", async () => {
  const { f, prior, remote, state } = await rosterInspectionFixture();
  await f.activateCloser();
  const hosts = ["mem_primary", "mem_secondary"];
  const changes = () => f.t.run(({ db }) => db.query("calvanaRosterChanges").take(3));
  const approval = { approvedAt: prior.approvedAt, approvedBy: prior.approvedBy, mappings: prior.mappings };

  await f.admin.action(connections.refresh, {});
  const confirmed = (await f.connection())!;
  expect(confirmed).toMatchObject(approval);
  expect(confirmed.catalog.calendars.find((c) => c.id === "cal_primary")?.hosts).toEqual(hosts);
  const original = await changes();
  expect(original).toMatchObject([{ calendarId: "cal_primary", hosts }]);

  const provider = remote.fetch.getMockImplementation()!;
  state.hosts = ["mem_primary"];
  state.forms = 0;
  vi.setSystemTime(NOW + 3_000);
  remote.fetch.mockImplementation(async (input, init) =>
    new URL(input).pathname === "/v1/prospects" ? Response.json({}, { status: 503 }) : provider(input, init));
  await expect(f.admin.action(connections.refresh, {})).rejects.toThrow();
  expect(await f.connection()).toMatchObject({
    ...approval, checkedAt: confirmed.checkedAt, catalog: confirmed.catalog,
    rosterPending: { calendarIds: ["cal_primary"] },
  });
  expect(await changes()).toEqual(original);

  remote.fetch.mockImplementation(provider);
  state.hosts = hosts;
  state.forms = 0;
  const checkedAt = NOW + 5_000;
  vi.setSystemTime(checkedAt);
  await f.admin.action(connections.refresh, {});

  const current = await f.connection();
  expect(current).toMatchObject({ ...approval, checkedAt, lastGoodCatalogAt: checkedAt, catalog: confirmed.catalog });
  expect(current?.rosterPending).toBeUndefined();
  expect(await changes()).toMatchObject([original[0], {
    calendarId: "cal_primary", previousCheckedAt: confirmed.checkedAt, checkedAt,
    previousHosts: hosts, hosts, observedAbsent: ["mem_secondary"],
  }]);
});

it("ignores more than a hundred unrelated uncertain commands without losing an affected command", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  const first = await seedRosterCommand(f, prior, { operation: "change_host", state: "uncertain", calendarId: "cal_secondary" });
  await f.t.run(async ({ db }) => {
    const sample = (await db.get("bookingCommands", first))!;
    for (let i = 0; i < 101; i++) {
      const { tenantId, userId, generation, version, provider, operation, state, createdAt, updatedAt } = sample;
      await db.insert("bookingCommands", {
        tenantId, userId, generation, version, provider, operation, state, createdAt, updatedAt, calendarId: "cal_secondary",
        requestId: "other-" + i, key: "other-" + i, fingerprint: "other-" + i,
      });
    }
  });
  await f.admin.action(connections.refresh, {});
  expect((await f.connection())?.rosterAt).toBe(Date.now());
  await seedRosterCommand(f, prior, { operation: "reschedule", state: "uncertain", calendarId: "cal_primary" });
  state.forms = 0;
  state.hosts = ["mem_primary"];
  vi.setSystemTime(NOW + 3_000);
  await f.admin.action(connections.refresh, {});
  expect((await f.connection())?.rosterPending?.calendarIds).toEqual(["cal_primary"]);
});

it("bounds stale inspections and the follow-up requests they can schedule", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  for (let i = 0; i < 4; i++) {
    state.forms = 0;
    const before = (await f.connection())!;
    await expect(runInspection(f, before, (runMutation) => async (ref, ...args) => {
      if (getFunctionName(ref) === updateCatalogName) vi.setSystemTime(Date.now() + 65_000);
      return runMutation(ref, ...args);
    })).rejects.toThrow("setup changed during the check");
    const current = (await f.connection())!;
    expect(current.approvedAt).toBe(prior.approvedAt);
    expect(current.checkedAt).toBe(prior.checkedAt);
    expect(current.lastGoodCatalogAt).toBe(prior.lastGoodCatalogAt);
    if (i > 1) expect(current.rosterRecheckAt).toBeUndefined();
    else expect(current.rosterRecheckAt).toBeGreaterThan(Date.now());
    vi.setSystemTime(Date.now() + 1_000);
  }
  const checks = await f.t.run(async ({ db }) => (await db.system.query("_scheduled_functions").take(50))
    .filter((job) => job.name === "calvana/connections:recheckRoster"));
  expect(checks).toHaveLength(2);
  state.forms = 0;
  vi.setSystemTime(prior.checkedAt + 11 * 60_000);
  await f.t.action(internal.calvana.connections.refreshScheduled, { tenantId: f.tenantId });
  expect((await f.connection())?.rosterAt).toBe(Date.now());
});

it.each(["transient with a form edit", "scope denial"] as const)(
  "preserves observed membership when an independent probe returns a %s", async (scenario) => {
    const { f, prior, remote, state } = await rosterInspectionFixture();
    const provider = remote.fetch.getMockImplementation()!;
    const original = remote.form.updated_at;
    const denied = scenario === "scope denial";
    if (!denied) remote.form.updated_at = new Date(NOW + 1_500).toISOString();
    remote.fetch.mockImplementation(async (input, init) => {
      if (new URL(input).pathname !== "/v1/prospects") return provider(input, init);
      await setImmediate();
      return denied ? Response.json({ code: "insufficient_scope", status: 403, detail: "Missing scope" },
        { status: 403, headers: { "Content-Type": "application/problem+json" } }) : Response.json({}, { status: 503 });
    });
    await expect(f.admin.action(connections.refresh, {})).rejects.toThrow();
    const last = (await f.connection())!;
    if (denied) {
      expect(last.error).toBe("insufficient_scope");
      expect(last.approvedAt).toBeUndefined();
    } else {
      expect(last.rosterPending?.calendarIds).toEqual(["cal_primary"]);
      expect(last.checkedAt).toBe(prior.checkedAt);
    }
    state.hosts = ["mem_primary"];
    state.forms = 0;
    remote.form.updated_at = original;
    remote.fetch.mockImplementation(provider);
    vi.setSystemTime(NOW + 5_000);
    await f.admin.action(connections.refresh, {});
    expect((await f.status()).calvana?.approvalReview).toMatchObject({ cutoff: prior.checkedAt });
    expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(1))).toEqual([]);
  },
);

it.each(["members denied", "members interrupted", "members interrupted with form edit", "calendar paging interrupted"] as const)(
  "retains changed hosts on a partial catalog when %s", async (failure) => {
    const { f, prior, state, remote } = await rosterInspectionFixture();
    const original = remote.form.updated_at;
    const revoked = failure === "members denied";
    const edited = failure === "members interrupted with form edit";
    if (edited) remote.form.updated_at = new Date(NOW + 1_500).toISOString();
    const provider = remote.fetch.getMockImplementation()!;
    remote.fetch.mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (failure === "calendar paging interrupted" && url.pathname === "/v1/calendars") {
        if (url.searchParams.get("cursor")) return Response.json({}, { status: 503 });
        const page = await (await provider(input, init)).json();
        return Response.json({ ...page, has_more: true, next_cursor: "more-calendars" });
      }
      if (failure.startsWith("members") && url.pathname === "/v1/members") {
        await setImmediate();
        return revoked ? Response.json({ code: "insufficient_scope", status: 403, detail: "Missing scope" },
          { status: 403, headers: { "Content-Type": "application/problem+json" } }) : Response.json({}, { status: 503 });
      }
      return provider(input, init);
    });
    await expect(f.admin.action(connections.refresh, {})).rejects.toThrow();
    const incomplete = (await f.connection())!;
    expect(incomplete.catalog).toEqual(prior.catalog);
    if (revoked) {
      expect(incomplete.error).toBe("insufficient_scope");
      expect(incomplete.approvedAt).toBeUndefined();
    } else {
      expect(incomplete.rosterPending?.calendarIds).toEqual(["cal_primary"]);
      expect(incomplete.checkedAt).toBe(prior.checkedAt);
    }
    state.forms = 0;
    state.hosts = ["mem_primary"];
    remote.form.updated_at = original;
    remote.fetch.mockImplementation(provider);
    vi.setSystemTime(NOW + 4_000);
    await f.admin.action(connections.refresh, {});
    if (revoked || edited) {
      expect((await f.status()).calvana?.approvalReview).toMatchObject({ cutoff: prior.checkedAt });
    } else {
      expect((await f.connection())?.rosterAt).toBe(Date.now());
      expect(await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(2))).toMatchObject([{
        previousCheckedAt: prior.checkedAt, checkedAt: NOW + 4_000,
        hosts: ["mem_primary"], previousHosts: ["mem_primary"],
      }]);
    }
  },
);

it("refuses to publish an observation that raced a switch to Calendly", async () => {
  const { f, prior } = await rosterInspectionFixture();
  const check = runInspection(f, prior, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) === updateCatalogName) {
      await f.t.run(async ({ db }) => {
        const tenant = (await db.get("tenants", f.tenantId))!;
        await db.patch("tenants", f.tenantId, {
          bookingProvider: "calendly", bookingProviderVersion: tenant.bookingProviderVersion! + 1,
        });
      });
    }
    return runMutation(ref, ...args);
  });
  await expect(check).rejects.toThrow("setup changed during the check");
  const after = (await f.connection())!;
  expect(after).toMatchObject({ checkedAt: prior.checkedAt, approvedAt: prior.approvedAt, catalog: prior.catalog });
  expect(after.rosterAt).toBeUndefined();
  expect((await f.status()).selected).toBe("calendly");
});

it.each([false, true])("discards a refresh started under Calendly when Calvana becomes selected, expired = %s", async (expired) => {
  const { f, prior, state } = await rosterInspectionFixture();
  await f.t.run(async ({ db }) => {
    const tenant = (await db.get("tenants", f.tenantId))!;
    await db.patch("tenants", f.tenantId, {
      bookingProvider: "calendly", bookingProviderVersion: tenant.bookingProviderVersion! + 1,
    });
  });
  if (!expired) state.hosts = ["mem_primary"];
  const { version } = await f.status();
  const check = runInspection(f, prior, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) === updateCatalogName) {
      await f.admin.mutation(settings.select, { provider: "calvana", expectedVersion: version });
      if (expired) vi.setSystemTime(NOW + 21 * 60_000);
    }
    return runMutation(ref, ...args);
  });
  await expect(check).rejects.toThrow("setup changed during the check");
  const after = (await f.connection())!;
  expect(after).toMatchObject({
    checkedAt: prior.checkedAt, lastGoodCatalogAt: prior.lastGoodCatalogAt,
    approvedAt: prior.approvedAt, catalog: prior.catalog,
  });
  expect(after.rosterAt).toBeUndefined();
  expect((await f.status()).selected).toBe("calvana");
});

it("retains both observed calendars when a pending refresh races a provider switch", async () => {
  const { f, prior, state } = await rosterInspectionFixture();
  state.health = "checking";
  await f.admin.action(connections.refresh, {});
  expect((await f.connection())?.rosterPending?.calendarIds).toEqual(["cal_primary"]);

  await f.t.run(async ({ db }) => {
    const tenant = (await db.get("tenants", f.tenantId))!;
    await db.patch("tenants", f.tenantId, {
      bookingProvider: "calendly", bookingProviderVersion: tenant.bookingProviderVersion! + 1,
    });
  });
  const { version } = await f.status();
  state.forms = 0;
  state.hosts = ["mem_primary"];
  state.secondary = ["mem_primary", "mem_secondary"];
  state.health = "operational";
  vi.setSystemTime(NOW + 4_000);
  const check = runInspection(f, (await f.connection())!, (runMutation) => async (ref, ...args) => {
    if (getFunctionName(ref) === updateCatalogName)
      await f.admin.mutation(settings.select, { provider: "calvana", expectedVersion: version });
    return runMutation(ref, ...args);
  });
  await expect(check).rejects.toThrow("setup changed during the check");
  expect((await f.connection())?.rosterPending?.calendarIds).toEqual(["cal_primary", "cal_secondary"]);

  state.forms = 0;
  state.secondary = ["mem_secondary"];
  vi.setSystemTime(NOW + 6_000);
  await f.admin.action(connections.refresh, {});
  const changes = await f.t.run(({ db }) => db.query("calvanaRosterChanges").take(3));
  expect(changes.map((row) => row.calendarId).sort()).toEqual(["cal_primary", "cal_secondary"]);
  expect(changes.every((row) => row.previousCheckedAt === prior.checkedAt)).toBe(true);
});
