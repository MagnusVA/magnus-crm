import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookingHarness } from "../../tests/bookingHarness";
import { insertCloserMeeting } from "../../tests/closerPipelineFixtures";
import { harnessCloserId, insertDeal } from "../../tests/dealStageFixtures";
import { api, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { initialSettings } from "../callInsights/settings";
import { openSecret, sealSecret, sha256Hex } from "../lib/secretBox";
import { FATHOM_TOKEN_URL, grantAad } from "./config";
import { insertReceipt, MAX_ATTEMPTS, RECEIPT_LIFETIME_MS, STALE_AFTER_MS } from "./ingest";

const NOW = Date.parse("2026-11-27T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const EMAIL = "closer@example.com";
const ALIAS = "closer@fathom.example";
const BUYER = "deal-person@example.com";
const ACCESS = "closer-access";
const REFRESH = "closer-refresh";
const SECRET = "whsec_test";
const WEBHOOK = "closer/hook";
const BASE = "https://api.fathom.ai/external/v1";
const REDIRECT = "https://app.example.com/callback/fathom";
const TEAM_TRIGGERS = ["my_recordings", "my_shared_with_team_recordings"];
const SYNC = internal.fathom.closerSync;
const GRANTS = internal.fathom.grants;
const OAUTH = internal.fathom.closerOAuth;
const INGEST = internal.fathom.ingest;
const CONNECTIONS = api.fathom.closerConnections;

let tokenKey: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tokenKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("FATHOM_CLIENT_ID", "fathom-test-client");
  vi.stubEnv("FATHOM_CLIENT_SECRET", "fathom-test-secret");
  vi.stubEnv("FATHOM_TOKEN_KEY", tokenKey);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
  vi.stubEnv("CONVEX_SITE_URL", "https://site.example.com");
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Grant = Doc<"fathomGrants">;
type Receipt = Doc<"fathomWebhookEvents">;
type Slot = NonNullable<Grant["live"]>;
type SlotName = "live" | "history";

async function credentials(tenantId: Id<"tenants">, grantKey: string, accessToken = ACCESS) {
  const [accessTokenEnc, refreshTokenEnc, webhookSecretEnc] = await Promise.all([
    sealSecret(tokenKey, accessToken, grantAad(tenantId, grantKey, "access")),
    sealSecret(tokenKey, REFRESH, grantAad(tenantId, grantKey, "refresh")),
    sealSecret(tokenKey, SECRET, grantAad(tenantId, grantKey, "webhookSecret")),
  ]);
  return { grantKey, accessTokenEnc, refreshTokenEnc, webhookSecretEnc, accessExpiresAt: NOW + DAY };
}

async function fixture(overrides: Partial<Grant> = {}) {
  const f = await bookingHarness();
  rateLimiterTest.register(f.t);
  const userId = await f.t.run(harnessCloserId);
  const tokens = await credentials(f.tenantId, "grant-test-key");
  const { connectionId, grantId } = await f.t.run(async (ctx) => {
    const connectionId = await ctx.db.insert("fathomCloserConnections", {
      tenantId: f.tenantId, userId, status: "active", revision: 1, connectedAt: NOW,
    });
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId: f.tenantId, userId, connectionId, state: "active",
      tokenVersion: 1, lastAuthOkAt: NOW, liveWatermark: NOW - HOUR, historyEpoch: 1,
      webhookId: WEBHOOK, ...tokens, ...overrides,
    });
    await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
    return { connectionId, grantId };
  });
  return {
    ...f, userId, connectionId, grantId,
    grant: () => f.t.run(async (ctx) => (await ctx.db.get("fathomGrants", grantId))!),
    connection: () => f.t.run(async (ctx) => (await ctx.db.get("fathomCloserConnections", connectionId))!),
    patchGrant: (fields: Partial<Grant>) =>
      f.t.run((ctx) => ctx.db.patch("fathomGrants", grantId, fields)),
    sweep: () => f.t.mutation(SYNC.sweep, {}),
    receipts: () => f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(30)),
    storage: () => f.t.run((ctx) => ctx.db.system.query("_storage").take(30)),
    jobs: (name: string) => f.t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").take(100)).filter((job) => job.name === name),
    ),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function mockFathom(reply: (request: Request) => Response | Promise<Response>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => reply(new Request(input, init)));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function requests(fetch: ReturnType<typeof mockFathom>) {
  return fetch.mock.calls.map(([input, init]) => new Request(input, init));
}

function expectApi(request: Request, path: string, method = "GET", token = ACCESS) {
  const url = new URL(request.url);
  expect(`${url.origin}${url.pathname}`).toBe(`${BASE}${path}`);
  expect(request.method).toBe(method);
  expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
  expect(request.headers.has("X-Api-Key")).toBe(false);
  return url.searchParams;
}

function item(recordingId: number, email = EMAIL, at = NOW - 15 * MINUTE) {
  return {
    recording_id: recordingId,
    recorded_by: { email, name: "Magnus Closer" },
    url: `https://fathom.video/calls/${recordingId}`,
    share_url: `https://fathom.video/share/${recordingId}`,
    title: "Sales call",
    scheduled_start_time: new Date(at).toISOString(),
    recording_start_time: new Date(at).toISOString(),
    recording_end_time: new Date(at + 10 * MINUTE).toISOString(),
    calendar_invitees_domains_type: "one_or_more_external",
    calendar_invitees: [{ email: BUYER, is_external: true }],
    action_items: [{ description: "Follow up" }],
  };
}

function page(items: ReturnType<typeof item>[] = [], nextCursor: string | null = null) {
  return Response.json({ items, next_cursor: nextCursor, limit: 20 });
}

function slotRef(grantId: Id<"fathomGrants">, slot: SlotName, state: Slot) {
  return { grantId, slot, holder: state.holder!, epoch: state.epoch };
}

async function runSlot(f: Fixture, slot: SlotName = "live") {
  const state = (await f.grant())[slot];
  expect(state?.holder).toEqual(expect.any(String));
  await f.t.action(SYNC.runPage, { ...slotRef(f.grantId, slot, state!), attempt: 0 });
}

function expectPageRequest(
  request: Request,
  slot: Pick<Slot, "fromMs" | "toMs" | "emails">,
  { cursor = null, actionItems = true, token = ACCESS }: {
    cursor?: string | null; actionItems?: boolean; token?: string;
  } = {},
) {
  const params = expectApi(request, "/meetings", "GET", token);
  expect(params.get("created_after")).toBe(new Date(slot.fromMs).toISOString());
  expect(params.get("created_before")).toBe(new Date(slot.toMs).toISOString());
  expect(params.getAll("recorded_by[]")).toEqual(slot.emails);
  expect(params.get("include_action_items")).toBe(actionItems ? "true" : null);
  expect(params.get("cursor")).toBe(cursor);
}

function checkpoint(f: Fixture, slot: SlotName, state: Slot, nextCursor: string | null) {
  return f.t.mutation(SYNC.checkpointPage, {
    ...slotRef(f.grantId, slot, state), expectedCursor: state.cursor ?? null, nextCursor, items: [],
  });
}

function newReceipt(f: Fixture, fields: Partial<Receipt> & Pick<Receipt, "webhookMessageId">) {
  return f.t.run((ctx) => ctx.db.insert("fathomWebhookEvents", {
    tenantId: f.tenantId, grantId: f.grantId, status: "pending", receivedAt: NOW, payload: "",
    ...fields,
  }));
}

describe("Fathom closer sync pages", () => {
  it("drains a burst of 40 history receipts that each need a summary and transcript", async () => {
    const f = await fixture();
    // A recovered backlog has time for the fetches, but can't afford abandoned slots.
    vi.setSystemTime(NOW - RECEIPT_LIFETIME_MS + 15 * MINUTE);
    const recordedAt = Date.now() - DAY;
    const recordingIds = Array.from({ length: 40 }, (_, index) => index + 1);
    await f.t.run(async (ctx) => {
      const grant = (await ctx.db.get("fathomGrants", f.grantId))!;
      for (const id of recordingIds) {
        const payloadStorageId = await ctx.storage.store(new Blob([JSON.stringify(item(id, EMAIL, recordedAt))]));
        await insertReceipt(ctx, {
          grant,
          webhookMessageId: `hist:${f.grantId}:1:${id}`,
          payloadStorageId,
        });
      }
    });
    vi.setSystemTime(NOW);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    mockFathom((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/summary")) return Response.json({ summary: { markdown_formatted: "Summary" } });
      if (path.endsWith("/transcript")) return Response.json({ transcript: [] });
      throw new Error(`Unexpected Fathom request to ${path}`);
    });

    await f.t.finishAllScheduledFunctions(vi.advanceTimersToNextTimer);

    const rows = await f.t.run((ctx) => ctx.db.query("callRecordings").take(41));
    expect.soft(rows.map((row) => row.fathomRecordingId).sort((a, b) => a - b)).toEqual(recordingIds);
    const receipts = await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(41));
    expect(receipts.map((receipt) => receipt.status)).toEqual(recordingIds.map(() => "processed"));
    expect(receipts.some((receipt) => (receipt.attempts ?? 0) > 0)).toBe(true);
  }, 20_000);

  it("opens a live window, pages with the same filters, and keeps a payload only for each new own recording", async () => {
    const f = await fixture({ provenBy: "admin", provenEmail: ALIAS });
    const watermark = (await f.grant()).liveWatermark;
    await f.t.run((ctx) => ctx.db.insert("callRecordings", {
      tenantId: f.tenantId, recordedByEmail: EMAIL, recordedByUserId: f.userId,
      fathomRecordingId: 1, url: "https://fathom.video/calls/1", shareUrl: "https://fathom.video/share/1",
      title: "Already imported", recordingStartAt: NOW - HOUR, recordingEndAt: NOW,
      inviteeEmails: [], matchStatus: "unmatched", createdAt: NOW - HOUR,
    }));
    const receiptId = await newReceipt(f, { webhookMessageId: `sync:${f.grantId}:2` });
    const own = item(3, ALIAS.toUpperCase());
    const fetch = mockFathom((request) =>
      new URL(request.url).searchParams.has("cursor")
        ? page([own, item(5)])
        : page([item(1), item(2), own, item(4, "teammate@example.com")], "page+2"),
    );

    await f.sweep();
    const window = { fromMs: watermark - 6 * HOUR, toMs: NOW, emails: [EMAIL, ALIAS] };
    const first = (await f.grant()).live!;
    expect(first).toMatchObject({ ...window, startedAt: NOW, epoch: 0, holder: expect.any(String) });
    const runArgs = { ...slotRef(f.grantId, "live", first), attempt: 0 };
    expect(await f.jobs(getFunctionName(SYNC.runPage))).toMatchObject([
      { args: [runArgs], state: { kind: "pending" } },
    ]);

    await f.t.action(SYNC.runPage, runArgs);
    expectPageRequest(requests(fetch)[0], window);
    expect(await f.grant()).toMatchObject({ liveWatermark: watermark, live: { cursor: "page+2" } });
    expect((await f.connection()).lastSyncedAt).toBeUndefined();
    const receipts = await f.receipts();
    expect(receipts).toMatchObject([
      { _id: receiptId, webhookMessageId: `sync:${f.grantId}:2` },
      { webhookMessageId: `sync:${f.grantId}:3`, grantId: f.grantId, status: "pending" },
    ]);
    expect((await f.storage()).map((file) => file._id)).toEqual([receipts[1].payloadStorageId]);
    const savedPayload = await f.t.run(async (ctx) =>
      (await ctx.storage.get(receipts[1].payloadStorageId!))?.text(),
    );
    expect.soft(savedPayload && JSON.parse(savedPayload)).toEqual(own);
    const [firstPageJob, nextPageJob] = await f.jobs(getFunctionName(SYNC.runPage));
    expect(nextPageJob).toMatchObject({ args: firstPageJob.args, scheduledTime: NOW + 2_000 });

    vi.setSystemTime(NOW + 2_000);
    await f.t.action(SYNC.runPage, runArgs);
    expect(fetch).toHaveBeenCalledTimes(2);
    expectPageRequest(requests(fetch)[1], window, { cursor: "page+2" });
    expect(await f.grant()).toMatchObject({ liveWatermark: NOW });
    expect((await f.grant()).live).toBeUndefined();
    expect((await f.connection()).lastSyncedAt).toBe(NOW + 2_000);
    const finalReceipts = await f.receipts();
    expect(finalReceipts.map((event) => event.webhookMessageId)).toEqual([
      `sync:${f.grantId}:2`, `sync:${f.grantId}:3`, `sync:${f.grantId}:5`,
    ]);
    expect((await f.storage()).map((file) => file._id)).toEqual(
      finalReceipts.slice(1).map((event) => event.payloadStorageId),
    );
  });

  it("closes an empty last page without moving a newer live watermark backward", async () => {
    const f = await fixture();
    const fetch = mockFathom(() => page());
    await f.sweep();
    await f.patchGrant({ liveWatermark: NOW + HOUR });
    await runSlot(f);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await f.grant()).live).toBeUndefined();
    expect((await f.grant()).liveWatermark).toBe(NOW + HOUR);
    expect((await f.connection()).lastSyncedAt).toBe(NOW);
    expect(await f.receipts()).toEqual([]);
    expect(await f.storage()).toEqual([]);
  });

  it("kicks 90 days of history on activation and closes it at the end of the last page", async () => {
    const f = await fixture();
    const activation = await activate(f, 1, "new-history");
    expect(activation.ok).toBe(true);
    if (!activation.ok) return;
    const { grantId } = activation;
    const read = () => f.t.run(async (ctx) => (await ctx.db.get("fathomGrants", grantId))!);
    expect(await f.jobs(getFunctionName(SYNC.kickGrant))).toMatchObject([{ args: [{ grantId }] }]);
    expect((await read()).history?.holder).toBeUndefined();
    await f.t.mutation(SYNC.kickGrant, { grantId });
    const grant = await read();
    const window = { fromMs: NOW - 90 * DAY, toMs: NOW, emails: [EMAIL] };
    expect(grant.history).toMatchObject({ ...window, epoch: 1, holder: expect.any(String) });
    expect(grant.live).toBeUndefined();
    const args = { ...slotRef(grantId, "history", grant.history!), attempt: 0 };
    expect(await f.jobs(getFunctionName(SYNC.runPage))).toMatchObject([{ args: [args] }]);

    const fetch = mockFathom(() => page([item(6)]));
    vi.setSystemTime(NOW + MINUTE);
    await f.t.action(SYNC.runPage, args);
    expectPageRequest(requests(fetch)[0], window, { token: "new-access" });
    const finished = await read();
    expect(finished.history).toBeUndefined();
    expect(finished.historyDoneAt).toBe(NOW + MINUTE);
    expect((await f.connection()).lastSyncedAt).toBe(NOW + MINUTE);
    const [event] = await f.receipts();
    expect(event).toMatchObject({ grantId, webhookMessageId: `hist:${grantId}:1:6` });
    expect((await f.storage()).map((blob) => blob._id)).toEqual([event.payloadStorageId]);
  });

  it("reopens 90 days of history when a refresh recovers a grant from Reconnect", async () => {
    const f = await fixture({ historyEpoch: 4, historyDoneAt: NOW - DAY });
    await f.t.mutation(GRANTS.refreshFailed, {
      grantId: f.grantId, holder: "refresh", expectedVersion: 1, reason: "unclear",
    });
    expect((await f.connection()).status).toBe("needs_reconnect");
    const paused = await f.grant();
    expect(paused.authLostAtVersion).toBe(paused.tokenVersion);
    const { accessTokenEnc, refreshTokenEnc, accessExpiresAt } =
      await credentials(f.tenantId, paused.grantKey, "recovered-access");

    expect(await f.t.mutation(GRANTS.completeRefresh, {
      grantId: f.grantId, expectedVersion: paused.tokenVersion,
      accessTokenEnc, refreshTokenEnc, accessExpiresAt,
    })).toBe(true);

    expect((await f.connection()).status).toBe("active");
    const recovered = await f.grant();
    expect(recovered).toMatchObject({
      historyEpoch: 5,
      history: { fromMs: NOW - 90 * DAY, toMs: NOW, emails: [EMAIL], epoch: 5 },
    });
    expect(recovered.historyDoneAt).toBeUndefined();
    expect(await f.jobs(getFunctionName(SYNC.kickGrant))).toMatchObject([
      { args: [{ grantId: f.grantId }], state: { kind: "pending" } },
    ]);
  });

  it.each(["holder", "cursor", "epoch", "inactive"] as const)(
    "rejects a page after the %s changes during listing and deletes the unclaimed blob",
    async (race) => {
      const slot = race === "epoch" ? "history" : "live";
      const f = await fixture(race === "epoch" ? {
        candidate: { email: ALIAS, matchedOwnMeeting: true, seenAt: NOW },
        history: { fromMs: NOW - DAY, toMs: NOW, emails: [EMAIL], epoch: 1, startedAt: NOW },
      } : {});
      if (slot === "history") await f.t.mutation(SYNC.kickGrant, { grantId: f.grantId });
      else await f.sweep();
      const before = (await f.grant())[slot]!;
      let raced: { grant: Grant; connection: Doc<"fathomCloserConnections"> } | undefined;
      const fetch = mockFathom(async () => {
        if (race === "holder") await f.patchGrant({ live: { ...before, holder: "new-holder" } });
        if (race === "cursor") {
          if (!(await checkpoint(f, slot, before, "saved-by-other-page")))
            throw new Error("Could not save the competing checkpoint");
        }
        if (race === "epoch") {
          await f.admin.mutation(CONNECTIONS.approveCandidate, {
            grantId: f.grantId, connectionId: f.connectionId, email: ALIAS,
          });
        }
        if (race === "inactive")
          await f.t.run((ctx) => ctx.db.patch("users", f.userId, { isActive: false }));
        raced = { grant: await f.grant(), connection: await f.connection() };
        return page([item(7)], "stale-next-page");
      });
      await runSlot(f, slot);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(raced).toBeDefined();
      if (race === "epoch") expect(raced?.grant.history).toMatchObject({ epoch: 2, emails: [EMAIL, ALIAS] });
      expect(await checkpoint(f, slot, before, "another-stale-page")).toBe(false);
      expect(await f.grant()).toEqual(raced?.grant);
      expect(await f.connection()).toEqual(raced?.connection);
      expect(await f.receipts()).toEqual([]);
      expect(await f.storage()).toEqual([]);
      expect(await f.jobs(getFunctionName(INGEST.process))).toEqual([]);
      expect(await f.jobs(getFunctionName(SYNC.runPage))).toHaveLength(1);

      if (race === "epoch") {
        await f.t.mutation(SYNC.kickGrant, { grantId: f.grantId });
        const approved = (await f.grant()).history!;
        // A matching holder and cursor still cannot checkpoint the prior epoch.
        expect(await checkpoint(f, "history", { ...approved, epoch: before.epoch }, "stale"))
          .toBe(false);
        expect((await f.grant()).history).toEqual(approved);
      }
    },
  );

  it("reclaims an expired lease with its saved cursor and rejects the old worker's in-flight page", async () => {
    const f = await fixture();
    await f.sweep();
    expect(await checkpoint(f, "live", (await f.grant()).live!, "resume-here")).toBe(true);
    const old = (await f.grant()).live!;
    const seen = deferred<Request>();
    const oldReply = deferred<Response>();
    const fetch = mockFathom((request) => {
      if (fetch.mock.calls.length !== 1) return page();
      seen.resolve(request);
      return oldReply.promise;
    });
    const oldRun = runSlot(f);
    try {
      expectPageRequest(await seen.promise, old, { cursor: "resume-here" });
      vi.setSystemTime(old.leaseUntil! - 1);
      await f.sweep();
      expect((await f.grant()).live).toEqual(old);
      vi.setSystemTime(old.leaseUntil!);
      await f.sweep();
      expect((await f.grant()).live).toMatchObject({ cursor: "resume-here" });
      expect((await f.grant()).live?.holder).not.toBe(old.holder);
    } finally {
      oldReply.resolve(page([item(8)], "stale-cursor"));
      await oldRun;
    }
    expect(await checkpoint(f, "live", old, "stale-cursor")).toBe(false);
    expect(await f.storage()).toEqual([]);
    expect(await f.receipts()).toEqual([]);
    await runSlot(f);
    expectPageRequest(requests(fetch)[1], old, { cursor: "resume-here" });
    expect((await f.grant()).live).toBeUndefined();
  });

  it.each([400, 422])("restarts at page one with action items when a later page gets %s", async (status) => {
    const f = await fixture();
    await f.sweep();
    expect(await checkpoint(f, "live", (await f.grant()).live!, "page-with-action-items")).toBe(true);
    const original = (await f.grant()).live!;
    const fetch = mockFathom(() => fetch.mock.calls.length === 1 ? new Response(null, { status }) : page());
    await runSlot(f);

    // A stale cursor is the likelier cause: start over, keeping action items.
    expectPageRequest(requests(fetch)[0], original, { cursor: "page-with-action-items" });
    const grant = await f.grant();
    expect(grant.listActionItems).not.toBe(false);
    expect(grant.live).toMatchObject({ fromMs: original.fromMs, toMs: original.toMs, holder: original.holder });
    expect(grant.live?.cursor).toBeUndefined();
    const jobs = await f.jobs(getFunctionName(SYNC.runPage));
    expect(jobs).toHaveLength(2);
    expect(jobs[1]).toMatchObject({
      args: [{ ...slotRef(f.grantId, "live", original), attempt: 0, restarted: true }], scheduledTime: NOW,
    });
    await runSlot(f);
    expectPageRequest(requests(fetch)[1], original, {});
    expect((await f.grant()).live).toBeUndefined();
  });

  it.each([400, 422])("restarts without action items when page one gets %s", async (status) => {
    const f = await fixture();
    await f.sweep();
    const original = (await f.grant()).live!;
    const fetch = mockFathom(() => fetch.mock.calls.length === 1 ? new Response(null, { status }) : page());
    await runSlot(f);

    expectPageRequest(requests(fetch)[0], original, {});
    const grant = await f.grant();
    expect(grant.listActionItems).toBe(false);
    expect(grant.live?.cursor).toBeUndefined();
    await runSlot(f);
    expectPageRequest(requests(fetch)[1], original, { actionItems: false });
    expect((await f.grant()).live).toBeUndefined();
  });

  it("reschedules a 429 with its cursor and action-items flag intact", async () => {
    const f = await fixture({ listActionItems: true });
    await f.sweep();
    expect(await checkpoint(f, "live", (await f.grant()).live!, "page-to-retry")).toBe(true);
    const original = (await f.grant()).live!;
    const fetch = mockFathom(() => fetch.mock.calls.length === 1
      ? new Response(null, { status: 429, headers: { "Retry-After": "90" } })
      : page());
    await runSlot(f);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await f.grant()).toMatchObject({ listActionItems: true, live: original });
    const [, job] = await f.jobs(getFunctionName(SYNC.runPage));
    const args = { ...slotRef(f.grantId, "live", original), attempt: 1 };
    expect(job).toMatchObject({ args: [args], scheduledTime: NOW + 90_000 });
    vi.setSystemTime(NOW + 90_000);
    await f.t.action(SYNC.runPage, args);
    expectPageRequest(requests(fetch)[1], original, { cursor: "page-to-retry" });
    expect((await f.grant()).live).toBeUndefined();
  });
});

async function activate(f: Fixture, expectedRevision: number, key: string) {
  const { webhookSecretEnc: _webhookSecretEnc, ...tokens } = await credentials(f.tenantId, key, "new-access");
  return f.t.mutation(OAUTH.activateGrant, {
    ...tokens, tenantId: f.tenantId, userId: f.userId, connectionId: f.connectionId, expectedRevision,
  });
}

describe("Fathom stranded receipts", () => {
  it("restarts a stranded receipt whatever its attempts, and stops after its stranded-retry cap", async () => {
    const f = await fixture();
    const due = { receivedAt: NOW - DAY, nextAttemptAt: NOW - MINUTE };
    // Rate-limit retries raise attempts; only restarts after a dead job count here.
    const failedId = await newReceipt(f, {
      ...due, webhookMessageId: "failed", status: "failed", attempts: MAX_ATTEMPTS + 1,
    });
    const pendingId = await newReceipt(f, { ...due, webhookMessageId: "pending", strandedRetries: MAX_ATTEMPTS });

    await f.sweep();

    const receipts = await f.receipts();
    const failed = receipts.find((receipt) => receipt._id === failedId);
    expect(failed?.status).toBe("failed");
    expect(failed?.nextAttemptAt).toBeGreaterThan(NOW);
    const [job] = await f.jobs(getFunctionName(INGEST.process));
    expect(job).toMatchObject({
      _id: failed?.processJobId, args: [{ eventId: failedId }], state: { kind: "pending" },
    });
    const pending = receipts.find((receipt) => receipt._id === pendingId);
    expect(pending?.status).toBe("failed");
    expect(pending?.nextAttemptAt).toBeUndefined();
    expect(pending?.processJobId).toBeUndefined();
  });

  it("requeues due receipts with missing or failed jobs once and leaves pending or running jobs alone", async () => {
    const f = await fixture();
    const rolledBack = new Error("Roll back the scheduled job");
    let missingJobId: Id<"_scheduled_functions"> | undefined;
    await expect(f.t.run(async (ctx) => {
      missingJobId = await ctx.scheduler.runAfter(HOUR, SYNC.housekeeping, {});
      throw rolledBack;
    })).rejects.toBe(rolledBack);
    expect(missingJobId).toBeDefined();

    const { failedJobId, pendingJobId, runningJobId, runningReceiptId } = await f.t.run(async (ctx) => {
      const failedJobId = await ctx.scheduler.runAfter(0, OAUTH.consumeAttempt, {
        tenantId: f.tenantId, userId: f.userId, stateHash: "missing-state", nonceHash: "missing-nonce",
      });
      const runningReceiptId = await ctx.db.insert("fathomWebhookEvents", {
        tenantId: f.tenantId, grantId: f.grantId, receivedAt: NOW,
        webhookMessageId: "running", status: "pending", payload: JSON.stringify(item(20)),
        nextAttemptAt: NOW - 1, attempts: 2,
      });
      const runningJobId = await ctx.scheduler.runAfter(0, INGEST.process, { eventId: runningReceiptId });
      await ctx.db.patch("fathomWebhookEvents", runningReceiptId, { processJobId: runningJobId });
      const pendingJobId = await ctx.scheduler.runAfter(HOUR, INGEST.process, { eventId: runningReceiptId });
      return { failedJobId, pendingJobId, runningJobId, runningReceiptId };
    });
    const due = { nextAttemptAt: NOW - 1, attempts: 2 };
    const [missingId, failedId, pendingId, exhaustedId, futureId] = await Promise.all([
      newReceipt(f, { ...due, webhookMessageId: "missing", processJobId: missingJobId }),
      newReceipt(f, { ...due, webhookMessageId: "failed", status: "failed", processJobId: failedJobId }),
      newReceipt(f, { ...due, webhookMessageId: "pending", status: "failed", processJobId: pendingJobId }),
      newReceipt(f, { ...due, webhookMessageId: "exhausted", strandedRetries: MAX_ATTEMPTS }),
      newReceipt(f, { ...due, webhookMessageId: "future", nextAttemptAt: NOW + MINUTE }),
    ]);

    const fetching = deferred<void>();
    const summary = deferred<Response>();
    mockFathom((request) => {
      if (new URL(request.url).pathname.endsWith("/summary")) {
        fetching.resolve();
        return summary.promise;
      }
      return Response.json({ transcript: [] });
    });
    const failed = deferred<void>();
    const logFailure = vi.spyOn(console, "error").mockImplementation((...args) => {
      if (String(args[0]).includes(getFunctionName(OAUTH.consumeAttempt))) failed.resolve();
    });
    vi.advanceTimersByTime(1);
    try {
      await Promise.all([fetching.promise, failed.promise]);
      const job = (id: Id<"_scheduled_functions">) => f.t.run((ctx) => ctx.db.system.get("_scheduled_functions", id));
      expect(await job(missingJobId!)).toBeNull();
      expect(await job(failedJobId)).toMatchObject({ state: { kind: "failed" } });
      expect(await job(pendingJobId)).toMatchObject({ state: { kind: "pending" } });
      expect(await job(runningJobId)).toMatchObject({ state: { kind: "inProgress" } });

      await f.sweep();
      const afterSweep = await f.receipts();
      const receipt = (id: Id<"fathomWebhookEvents">) => afterSweep.find((row) => row._id === id)!;
      for (const [id, oldJobId] of [[missingId, missingJobId], [failedId, failedJobId]] as const) {
        const retried = receipt(id);
        // The sweep's restarts are counted apart from processing attempts.
        expect(retried.attempts).toBe(2);
        expect(retried.strandedRetries).toBe(1);
        expect(retried.processJobId).not.toBe(oldJobId);
        expect(retried.nextAttemptAt).toBeGreaterThan(Date.now());
        expect(await job(retried.processJobId!)).toMatchObject({
          name: getFunctionName(INGEST.process), args: [{ eventId: id }], state: { kind: "pending" },
        });
      }
      expect(receipt(pendingId)).toMatchObject({ processJobId: pendingJobId, attempts: 2 });
      expect(receipt(runningReceiptId)).toMatchObject({ processJobId: runningJobId, attempts: 2 });
      expect(receipt(exhaustedId)).toMatchObject({ status: "failed", strandedRetries: MAX_ATTEMPTS });
      expect(receipt(exhaustedId).nextAttemptAt).toBeUndefined();
      expect(receipt(exhaustedId).processJobId).toBeUndefined();
      expect(receipt(futureId)).toMatchObject({ attempts: 2, nextAttemptAt: NOW + MINUTE });
      expect(receipt(futureId).processJobId).toBeUndefined();

      await f.sweep();
      expect(await f.receipts()).toEqual(afterSweep);
    } finally {
      summary.resolve(Response.json({ summary: null }));
      await f.t.finishInProgressScheduledFunctions();
      logFailure.mockRestore();
    }
  });

  it("recovers a sync-only recording past the look-back and queues each match hook once", async () => {
    const f = await fixture();
    const recordingAt = NOW - 15 * MINUTE;
    const meetingId = await f.t.run(async (ctx) => {
      await ctx.db.patch("tenants", f.tenantId, {
        callInsights: initialSettings(f.userId, NOW),
        secondOpinion: { mode: "on", monthlyCapUsd: 40, changedAt: NOW, changedByUserId: f.userId },
      });
      const opportunityId = await insertDeal(ctx, {
        tenantId: f.tenantId, status: "no_show", fields: { assignedCloserId: f.userId },
      });
      return insertCloserMeeting(ctx, {
        tenantId: f.tenantId, opportunityId, closerId: f.userId, status: "no_show", scheduledAt: recordingAt,
      });
    });
    const recording = item(21, EMAIL, recordingAt);
    const fetch = mockFathom((request) => {
      const url = new URL(request.url);
      switch (url.pathname) {
        case "/external/v1/meetings": {
          const from = Date.parse(url.searchParams.get("created_after") ?? "");
          const to = Date.parse(url.searchParams.get("created_before") ?? "");
          return page(from <= recordingAt && recordingAt <= to ? [recording] : []);
        }
        case "/external/v1/recordings/21/summary":
          return Response.json({ summary: { markdown_formatted: "Sales call summary" } });
        case "/external/v1/recordings/21/transcript":
          return Response.json({ transcript: [
            { speaker: { display_name: "Buyer", matched_calendar_invitee_email: BUYER },
              timestamp: "00:00:10", text: "Can you tell me more?" },
          ] });
        default:
          throw new Error(`Unexpected Fathom request to ${url.pathname}`);
      }
    });

    await f.sweep();
    const [firstPage] = await f.jobs(getFunctionName(SYNC.runPage));
    await f.t.run((ctx) => ctx.scheduler.cancel(firstPage._id));
    await runSlot(f);
    const [stranded] = await f.receipts();
    expect(stranded).toMatchObject({ status: "pending", nextAttemptAt: NOW + STALE_AFTER_MS });
    expect(stranded.processJobId).toEqual(expect.any(String));
    expect(await f.t.run((ctx) => ctx.db.query("callRecordings").take(5))).toEqual([]);

    // Let a later scan advance the watermark while the original process job
    // is still pending, then lose the job before it ever runs.
    vi.setSystemTime(NOW + 7 * HOUR);
    await f.sweep();
    const [, bridgePage] = await f.jobs(getFunctionName(SYNC.runPage));
    await f.t.run((ctx) => ctx.scheduler.cancel(bridgePage._id));
    await runSlot(f);
    const [stillPending] = await f.receipts();
    expect(stillPending).toMatchObject({ _id: stranded._id, processJobId: stranded.processJobId });
    await f.t.run((ctx) => ctx.scheduler.cancel(stranded.processJobId!));

    vi.setSystemTime(stillPending.nextAttemptAt!);
    await f.sweep();
    expect((await f.grant()).live?.fromMs).toBeGreaterThan(recordingAt);
    const [requeued] = await f.receipts();
    expect(requeued).toMatchObject({ _id: stranded._id, strandedRetries: 1, status: "pending" });
    expect(requeued.processJobId).not.toBe(stranded.processJobId);

    vi.advanceTimersByTime(1);
    await f.t.finishInProgressScheduledFunctions();
    const [processed] = await f.receipts();
    expect(processed).toMatchObject({ _id: stranded._id, status: "processed" });
    expect(processed.nextAttemptAt).toBeUndefined();
    expect(await f.t.run((ctx) => ctx.db.system.get("_scheduled_functions", requeued.processJobId!)))
      .toMatchObject({ state: { kind: "success" } });
    const [stored, ...extra] = await f.t.run((ctx) => ctx.db.query("callRecordings").take(5));
    expect(extra).toEqual([]);
    expect(stored).toMatchObject({
      rawEventId: stranded._id, fathomRecordingId: 21, recordedByUserId: f.userId,
      meetingId, matchStatus: "matched", transcriptLineCount: 1, summaryMarkdown: "Sales call summary",
    });

    await f.t.action(INGEST.process, { eventId: stranded._id });
    expect(await f.t.run((ctx) => ctx.db.query("callRecordings").take(5))).toEqual([stored]);
    expect(await f.t.run((ctx) => ctx.db.query("secondOpinions").take(5))).toMatchObject([
      { meetingId, recordingId: stored._id, trigger: "recording_matched", record: { kind: "no_show" } },
    ]);
    expect(await f.jobs(getFunctionName(internal.secondOpinion.run.run))).toHaveLength(1);
    expect(await f.jobs(getFunctionName(internal.callInsights.trigger.onMatched))).toMatchObject([
      { args: [{ recordingId: stored._id }] },
    ]);
    const sent = requests(fetch);
    const listRequests = sent.filter((request) => new URL(request.url).pathname.endsWith("/meetings"));
    expect(listRequests).toHaveLength(3);
    expect(Date.parse(expectApi(listRequests[2], "/meetings").get("created_after")!))
      .toBeGreaterThan(recordingAt);
    const paths = sent.map((request) => new URL(request.url).pathname);
    expect(paths.filter((path) => path === "/external/v1/recordings/21/summary")).toHaveLength(1);
    expect(paths.filter((path) => path === "/external/v1/recordings/21/transcript")).toHaveLength(1);
  });
});

describe("Fathom closer webhook registration", () => {
  it("schedules registration for a missing webhook once its route reservation is ten minutes old", async () => {
    const f = await fixture({
      webhookId: undefined, webhookSecretEnc: undefined, routeKeyHash: "reserved", routeReservedAt: NOW,
    });
    vi.setSystemTime(NOW + 10 * MINUTE - 1);
    await f.sweep();
    expect(await f.jobs(getFunctionName(SYNC.ensureWebhook))).toEqual([]);

    vi.setSystemTime(NOW + 10 * MINUTE);
    await f.sweep();
    expect(await f.jobs(getFunctionName(SYNC.ensureWebhook))).toMatchObject([
      { args: [{ grantId: f.grantId }], state: { kind: "pending" } },
    ]);
  });

  it.each([null, 400, 422])("registers and seals a webhook after team-trigger response %s", async (status) => {
    const f = await fixture({ webhookId: undefined, webhookSecretEnc: undefined });
    const created = { id: 321, secret: "whsec_new_route" };
    const fetch = mockFathom(() => status !== null && fetch.mock.calls.length === 1
      ? new Response(null, { status })
      : Response.json(created, { status: 201 }));
    await f.sweep();
    expect(await f.jobs(getFunctionName(SYNC.ensureWebhook))).toMatchObject([
      { args: [{ grantId: f.grantId }], state: { kind: "pending" } },
    ]);

    await f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });
    const posts = requests(fetch);
    expect(posts).toHaveLength(status === null ? 1 : 2);
    for (const post of posts) expectApi(post, "/webhooks", "POST");
    const firstBody = await posts[0].json();
    expect(firstBody).toMatchObject({
      destination_url: expect.stringMatching(/^https:\/\/site\.example\.com\/webhooks\/fathom\/g\/[\w-]+$/),
      triggered_for: TEAM_TRIGGERS,
      include_transcript: true,
      include_summary: true,
      include_action_items: true,
    });
    const triggers = status === null ? TEAM_TRIGGERS : ["my_recordings"];
    if (posts.length === 2) expect(await posts[1].json()).toEqual({ ...firstBody, triggered_for: triggers });
    const route = new URL(firstBody.destination_url).pathname.split("/").at(-1)!;
    const grant = await f.grant();
    expect(grant).toMatchObject({
      webhookId: "321", webhookTriggers: triggers, routeKeyHash: await sha256Hex(route),
    });
    expect(grant.webhookSecretEnc).toEqual(expect.any(String));
    expect(grant.webhookSecretEnc).not.toBe(created.secret);
    expect(await openSecret(
      tokenKey, grant.webhookSecretEnc!, grantAad(f.tenantId, grant.grantKey, "webhookSecret"),
    )).toBe(created.secret);
  });

  it("uses the app's webhook secret when Fathom returns none, and deletes the webhook if there's neither", async () => {
    const appSecret = "whsec_app_level_secret";
    const f = await fixture({ webhookId: undefined, webhookSecretEnc: undefined });
    const fetch = mockFathom((request) =>
      request.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ id: 555 }, { status: 201 }));

    await f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });
    expect(requests(fetch).map((r) => r.method)).toEqual(["POST", "DELETE"]);
    expect((await f.grant()).webhookId).toBeUndefined();

    vi.stubEnv("FATHOM_WEBHOOK_SECRET", appSecret);
    await f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });
    const grant = await f.grant();
    expect(grant.webhookId).toBe("555");
    expect(await openSecret(
      tokenKey, grant.webhookSecretEnc!, grantAad(f.tenantId, grant.grantKey, "webhookSecret"),
    )).toBe(appSecret);
  });

  it("does not fall back to my_recordings when webhook creation gets a 429", async () => {
    const f = await fixture({ webhookId: undefined, webhookSecretEnc: undefined });
    const fetch = mockFathom(() => new Response(null, { status: 429, headers: { "Retry-After": "90" } }));
    await f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [post] = requests(fetch);
    expectApi(post, "/webhooks", "POST");
    expect(await post.json()).toMatchObject({ triggered_for: TEAM_TRIGGERS });
    const grant = await f.grant();
    expect(grant.webhookId).toBeUndefined();
    expect(grant.webhookSecretEnc).toBeUndefined();
    expect(grant.webhookTriggers).toBeUndefined();
    expect((await f.connection()).cooldownUntil).toBe(NOW + 90_000);
  });

  it("registers an own-recordings webhook without transcript or summary after two refusals", async () => {
    const f = await fixture({ webhookId: undefined, webhookSecretEnc: undefined });
    const fetch = mockFathom(() => fetch.mock.calls.length <= 2
      ? new Response(null, { status: 400 })
      : Response.json({ id: "without-content", secret: SECRET }, { status: 201 }));

    await f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });

    const posts = requests(fetch);
    expect(posts).toHaveLength(3);
    for (const post of posts) expectApi(post, "/webhooks", "POST");
    expect(await Promise.all(posts.map((post) => post.json()))).toMatchObject([
      { triggered_for: TEAM_TRIGGERS, include_transcript: true, include_summary: true },
      { triggered_for: ["my_recordings"], include_transcript: true, include_summary: true },
      { triggered_for: ["my_recordings"], include_transcript: false, include_summary: false },
    ]);
    expect(await f.grant()).toMatchObject({
      webhookId: "without-content", webhookTriggers: ["my_recordings"], webhookSecretEnc: expect.any(String),
    });
  });

  it.each(["route", "grant"] as const)(
    "deletes the webhook created after the %s changed during registration",
    async (race) => {
      const f = await fixture({ webhookId: undefined, webhookSecretEnc: undefined });
      const posting = deferred<Request>();
      const reply = deferred<Response>();
      const fetch = mockFathom((request) => {
        if (request.method === "POST") {
          posting.resolve(request);
          return reply.promise;
        }
        return new Response(null, { status: 204 });
      });
      const registration = f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });
      const replacedRoute = "replacement-route-hash";
      let replacementGrantId: Id<"fathomGrants"> | undefined;
      try {
        expectApi(await posting.promise, "/webhooks", "POST");
        expect((await f.grant()).routeKeyHash).toEqual(expect.any(String));
        if (race === "route") {
          vi.setSystemTime(NOW + 10 * MINUTE);
          expect(await f.t.mutation(GRANTS.reserveRoute, {
            grantId: f.grantId, routeKeyHash: replacedRoute,
          })).toBe(true);
        } else {
          const replacement = await activate(f, 1, "replacement-grant");
          expect(replacement.ok).toBe(true);
          if (replacement.ok) replacementGrantId = replacement.grantId;
        }
      } finally {
        reply.resolve(Response.json({ id: "loser/hook", secret: "whsec_loser" }, { status: 201 }));
        await registration;
      }

      if (race === "grant") {
        // The retired grant keeps the late webhook for its cleanup, which retries the delete.
        expect(fetch).toHaveBeenCalledTimes(1);
        expect((await f.grant()).webhookId).toBe("loser/hook");
        await f.t.action(SYNC.cleanupGrant, { grantId: f.grantId });
      }
      expect(fetch).toHaveBeenCalledTimes(2);
      expectApi(requests(fetch)[1], "/webhooks/loser%2Fhook", "DELETE");
      const grant = await f.grant();
      if (race === "route") expect(grant.webhookId).toBeUndefined();
      expect(grant.webhookSecretEnc).toBeUndefined();
      if (race === "route") expect(grant.routeKeyHash).toBe(replacedRoute);
      else {
        expect(grant.cleanupDoneAt).toEqual(expect.any(Number));
        expect(grant.state).toBe("retired");
        expect((await f.connection()).currentGrantId).toBe(replacementGrantId);
        const replacement = await f.t.run((ctx) => ctx.db.get("fathomGrants", replacementGrantId!));
        expect(replacement).toMatchObject({ state: "active" });
        expect(replacement?.webhookId).toBeUndefined();
        expect(replacement?.webhookSecretEnc).toBeUndefined();
      }
    },
  );

  it("deletes a late webhook at once when the connection turned to Reconnect during registration", async () => {
    const f = await fixture({ webhookId: undefined, webhookSecretEnc: undefined });
    const posting = deferred<void>();
    const reply = deferred<Response>();
    const fetch = mockFathom((request) => {
      if (request.method === "POST") {
        posting.resolve();
        return reply.promise;
      }
      return new Response(null, { status: 204 });
    });
    const registration = f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });
    try {
      await posting.promise;
      await f.t.run((ctx) =>
        ctx.db.patch("fathomCloserConnections", f.connectionId, { status: "needs_reconnect" }),
      );
    } finally {
      reply.resolve(Response.json({ id: "late-webhook", secret: SECRET }, { status: 201 }));
      await registration;
    }
    // Not parked: the grant can come back, and a webhook id without a secret would answer 503.
    expect(fetch).toHaveBeenCalledTimes(2);
    expectApi(requests(fetch)[1], "/webhooks/late-webhook", "DELETE");
    const grant = await f.grant();
    expect(grant.state).toBe("active");
    expect(grant.webhookId).toBeUndefined();
    expect(grant.routeKeyHash).toBeUndefined();
  });
});

function cleanupArgs(f: Fixture, revision = 2) {
  return { grantId: f.grantId, finishConnectionId: f.connectionId, finishRevision: revision };
}

async function expectErased(f: Fixture, now = Date.now()) {
  const grant = await f.grant();
  expect(grant).toMatchObject({ state: "retired", cleanupDoneAt: now });
  for (const field of [
    "accessTokenEnc", "refreshTokenEnc", "webhookSecretEnc", "refreshLease",
    "cleanupDueAt", "cleanupLeaseUntil",
  ]) expect(grant).not.toHaveProperty(field);
}

async function expectDisconnected(f: Fixture, now = Date.now()) {
  const connection = await f.connection();
  expect(connection).toMatchObject({ status: "disconnected", disconnectedAt: now });
  expect(connection.currentGrantId).toBeUndefined();
}

describe("Fathom retired grant cleanup", () => {
  it("erases a retired grant immediately when Fathom refuses webhook deletion with 403", async () => {
    const f = await fixture();
    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    const fetch = mockFathom(() => new Response(null, { status: 403 }));

    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));

    expect(fetch).toHaveBeenCalledTimes(1);
    expectApi(requests(fetch)[0], "/webhooks/closer%2Fhook", "DELETE");
    await expectErased(f);
    await expectDisconnected(f);
    expect((await f.grant()).cleanupAttempts).toBe(0);
    expect(await f.jobs(getFunctionName(SYNC.cleanupGrant))).toHaveLength(1);
  });

  it("waits at least 600 seconds to retry a rate-limited DELETE", async () => {
    const f = await fixture();
    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    const fetch = mockFathom(() => new Response(null, { status: 429, headers: { "Retry-After": "600" } }));

    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));

    expect(fetch).toHaveBeenCalledTimes(1);
    expectApi(requests(fetch)[0], "/webhooks/closer%2Fhook", "DELETE");
    const grant = await f.grant();
    expect(grant.cleanupAttempts).toBe(1);
    expect(grant.cleanupDueAt).toBeGreaterThanOrEqual(NOW + 600_000);
    const jobs = await f.jobs(getFunctionName(SYNC.cleanupGrant));
    expect(jobs).toHaveLength(2);
    expect(jobs[1]).toMatchObject({
      scheduledTime: grant.cleanupDueAt, args: [cleanupArgs(f)], state: { kind: "pending" },
    });
  });

  it("keeps tokens and the attempt count when cleanup waits for app settings", async () => {
    const f = await fixture();
    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    const before = await f.grant();
    const fetch = mockFathom(() => new Response(null, { status: 204 }));
    vi.stubEnv("FATHOM_CLIENT_ID", undefined);

    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));

    expect(fetch).not.toHaveBeenCalled();
    const grant = await f.grant();
    expect(grant).toMatchObject({
      accessTokenEnc: before.accessTokenEnc, refreshTokenEnc: before.refreshTokenEnc, cleanupAttempts: 0,
    });
    expect(grant.cleanupDoneAt).toBeUndefined();
    expect(grant.cleanupDueAt).toBeGreaterThan(NOW);
  });

  it("keeps a retired grant's tokens until its in-flight registration deletes the webhook", async () => {
    const f = await fixture({ webhookId: undefined, webhookSecretEnc: undefined });
    const posting = deferred<void>();
    const reply = deferred<Response>();
    const fetch = mockFathom((request) => {
      if (request.method === "POST") {
        posting.resolve();
        return reply.promise;
      }
      return new Response(null, { status: 204 });
    });

    const registering = f.t.action(SYNC.ensureWebhook, { grantId: f.grantId });
    try {
      await posting.promise;
      await f.closer.mutation(CONNECTIONS.disconnectMine, {});
      await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
      const during = await f.grant();
      expect(during).toMatchObject({
        state: "retired",
        routeKeyHash: expect.any(String),
        accessTokenEnc: expect.any(String),
        refreshTokenEnc: expect.any(String),
      });
      expect(during.cleanupDoneAt).toBeUndefined();
    } finally {
      reply.resolve(Response.json({ id: "late-webhook", secret: SECRET }));
      await registering;
    }

    // The late webhook goes to the retired grant's cleanup, which deletes it with the grant's token.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await f.grant()).webhookId).toBe("late-webhook");
    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
    expect(fetch).toHaveBeenCalledTimes(2);
    expectApi(requests(fetch)[1], "/webhooks/late-webhook", "DELETE");
    await expectErased(f);
    await expectDisconnected(f);
  });

  it.each([
    { reason: "deactivated", fields: { isActive: false }, deleteStatus: 204 },
    { reason: "role_changed", fields: { role: "tenant_admin" as const }, deleteStatus: 404 },
  ])("disconnects a closer for $reason and erases their grant after HTTP $deleteStatus", async ({
    reason, fields, deleteStatus,
  }) => {
    const f = await fixture();
    await f.t.run((ctx) => ctx.db.patch("users", f.userId, fields));
    const fetch = mockFathom(() => new Response(null, { status: deleteStatus }));
    await f.sweep();

    expect(await f.connection()).toMatchObject({ status: "disconnecting", disconnectReason: reason, revision: 2 });
    expect(await f.grant()).toMatchObject({
      state: "retired", retiredAt: NOW, cleanupDueAt: NOW, accessTokenEnc: expect.any(String),
    });
    expect(await f.jobs(getFunctionName(SYNC.runPage))).toEqual([]);
    expect(await f.jobs(getFunctionName(SYNC.cleanupGrant))).toMatchObject([
      { args: [cleanupArgs(f)], state: { kind: "pending" } },
    ]);
    expect(fetch).not.toHaveBeenCalled();

    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
    expect(fetch).toHaveBeenCalledTimes(1);
    expectApi(requests(fetch)[0], "/webhooks/closer%2Fhook", "DELETE");
    await expectErased(f);
    await expectDisconnected(f);
    expect((await f.connection()).disconnectReason).toBe(reason);
  });

  it("backs off failed webhook deletes and erases credentials on the eighth failure", async () => {
    const f = await fixture();
    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    const fetch = mockFathom(() => new Response(null, { status: 503 }));

    for (let attempt = 1; attempt <= 8; attempt++) {
      await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
      expect(fetch).toHaveBeenCalledTimes(attempt);
      expectApi(requests(fetch)[attempt - 1], "/webhooks/closer%2Fhook", "DELETE");
      const grant = await f.grant();
      expect(grant.cleanupAttempts).toBe(attempt);
      const jobs = await f.jobs(getFunctionName(SYNC.cleanupGrant));
      if (attempt < 8) {
        const due = Date.now() + 60_000 * 2 ** attempt;
        expect(grant).toMatchObject({
          cleanupDueAt: due, accessTokenEnc: expect.any(String), webhookSecretEnc: expect.any(String),
        });
        expect(grant.cleanupLeaseUntil).toBeUndefined();
        expect((await f.connection()).status).toBe("disconnecting");
        expect(jobs).toHaveLength(attempt + 1);
        expect(jobs.at(-1)).toMatchObject({ scheduledTime: due, args: [cleanupArgs(f)] });
        vi.setSystemTime(due);
      } else {
        expect(jobs).toHaveLength(8);
        await expectErased(f);
        await expectDisconnected(f);
      }
    }
  });

  it("does not let a duplicate queued cleanup bypass backoff", async () => {
    const f = await fixture();
    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    await f.t.mutation(SYNC.housekeeping, {});
    expect(await f.jobs(getFunctionName(SYNC.cleanupGrant))).toMatchObject([
      { args: [cleanupArgs(f)] }, { args: [cleanupArgs(f)] },
    ]);
    const fetch = mockFathom(() => new Response(null, { status: 503 }));
    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
    const backedOff = await f.grant();
    expect(backedOff).toMatchObject({ cleanupAttempts: 1, cleanupDueAt: NOW + 2 * MINUTE });

    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
    expect.soft(fetch).toHaveBeenCalledTimes(1);
    expect((await f.grant()).cleanupDueAt).toBe(backedOff.cleanupDueAt);
  });

  it("erases an unusable grant when its webhook delete and token refresh are refused", async () => {
    const f = await fixture();
    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    const fetch = mockFathom((request) => request.url === FATHOM_TOKEN_URL
      ? Response.json({ error: "invalid_grant" }, { status: 400 })
      : new Response(null, { status: 401 }));

    await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
    const [deleting, refreshing] = requests(fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    expectApi(deleting, "/webhooks/closer%2Fhook", "DELETE");
    expect(refreshing.url).toBe(FATHOM_TOKEN_URL);
    expect(refreshing.method).toBe("POST");
    expect(new URLSearchParams(await refreshing.text()).get("refresh_token")).toBe(REFRESH);
    await expectErased(f);
    await expectDisconnected(f);
    expect((await f.grant()).cleanupAttempts).toBe(0);
    expect(await f.jobs(getFunctionName(SYNC.cleanupGrant))).toHaveLength(1);
  });

  it("keeps a second cleanup runner out while the first one holds the lease", async () => {
    const f = await fixture();
    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    const deleting = deferred<void>();
    const reply = deferred<Response>();
    const fetch = mockFathom(() => {
      deleting.resolve();
      return reply.promise;
    });
    const first = f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
    try {
      await deleting.promise;
      expect((await f.grant()).cleanupLeaseUntil).toBeGreaterThan(NOW);
      expect(await f.t.mutation(GRANTS.claimCleanup, { grantId: f.grantId })).toBeNull();
      await f.t.action(SYNC.cleanupGrant, cleanupArgs(f));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect((await f.connection()).status).toBe("disconnecting");
      expect((await f.grant()).cleanupDoneAt).toBeUndefined();
    } finally {
      reply.resolve(new Response(null, { status: 204 }));
      await first;
    }
    await expectErased(f);
    await expectDisconnected(f);
  });

  it("rejects the old sign-in and keeps a newer disconnect intact when the old cleanup finishes again", async () => {
    const f = await fixture();
    const start = (stateHash: string) => f.t.mutation(OAUTH.beginAttempt, {
      tenantId: f.tenantId, userId: f.userId, stateHash, nonceHash: stateHash, redirectUri: REDIRECT,
    });
    const consume = (stateHash: string) => f.t.mutation(OAUTH.consumeAttempt, {
      tenantId: f.tenantId, userId: f.userId, stateHash, nonceHash: stateHash,
    });
    await start("before-disconnect");
    const oldAttempt = await consume("before-disconnect");
    expect(oldAttempt).toMatchObject({ connectionRevision: 1, connectionId: f.connectionId });

    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    await expect(start("during-disconnect")).rejects.toThrow("still disconnecting");
    const oldArgs = cleanupArgs(f);
    mockFathom(() => new Response(null, { status: 204 }));
    await f.t.action(SYNC.cleanupGrant, oldArgs);
    await expectDisconnected(f);

    expect(await activate(f, oldAttempt.connectionRevision, "stale-sign-in")).toEqual({
      ok: false, reason: "revision_changed",
    });
    expect(await f.t.run((ctx) => ctx.db.query("fathomGrants").take(5))).toHaveLength(1);
    await expectDisconnected(f);
    await start("after-disconnect");
    const freshAttempt = await consume("after-disconnect");
    expect(freshAttempt).toMatchObject({ connectionRevision: 2, connectionId: f.connectionId });
    const fresh = await activate(f, freshAttempt.connectionRevision, "fresh-sign-in");
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.grantId).not.toBe(f.grantId);
    expect(await f.connection()).toMatchObject({ status: "active", currentGrantId: fresh.grantId, revision: 3 });

    await f.closer.mutation(CONNECTIONS.disconnectMine, {});
    const latestConnection = await f.connection();
    expect(latestConnection).toMatchObject({ status: "disconnecting", currentGrantId: fresh.grantId, revision: 4 });
    const readNewGrant = () => f.t.run((ctx) => ctx.db.get("fathomGrants", fresh.grantId));
    const latestGrant = await readNewGrant();
    await f.t.mutation(GRANTS.finishCleanup, oldArgs);
    expect(await f.connection()).toEqual(latestConnection);
    expect(await readNewGrant()).toEqual(latestGrant);
  });

  it("finishes a cleaned disconnect, prunes stale sign-ins, and schedules only due and unleased cleanups", async () => {
    const f = await fixture();
    const ids = await f.t.run(async (ctx) => {
      await ctx.db.patch("fathomCloserConnections", f.connectionId, { status: "disconnecting", revision: 2 });
      await ctx.db.patch("fathomGrants", f.grantId, {
        state: "retired", cleanupDoneAt: NOW - 100,
        accessTokenEnc: undefined, refreshTokenEnc: undefined, webhookSecretEnc: undefined,
      });
      const waitingConnectionId = await ctx.db.insert("fathomCloserConnections", {
        tenantId: f.tenantId, userId: f.userId, status: "disconnecting", revision: 8,
      });
      const retired = (key: string, fields: Partial<Grant>) => ctx.db.insert("fathomGrants", {
        tenantId: f.tenantId, userId: f.userId, connectionId: waitingConnectionId,
        state: "retired", grantKey: key, tokenVersion: 1, historyEpoch: 1, liveWatermark: NOW,
        cleanupDueAt: NOW - 1, ...fields,
      });
      const dueGrantId = await retired("due-and-current", {});
      const otherDueGrantId = await retired("due-and-old", {});
      await retired("not-due", { cleanupDueAt: NOW + 1 });
      await retired("leased", { cleanupLeaseUntil: NOW + MINUTE });
      await retired("already-cleaned", { cleanupDoneAt: NOW - 1 });
      await ctx.db.patch("fathomCloserConnections", waitingConnectionId, { currentGrantId: dueGrantId });
      const attempt = (key: string, expiresAt: number) => ctx.db.insert("fathomOAuthStates", {
        tenantId: f.tenantId, userId: f.userId, connectionId: f.connectionId, connectionRevision: 1,
        stateHash: key, nonceHash: key, redirectUri: REDIRECT, expiresAt,
      });
      const stale = await attempt("stale", NOW - HOUR - 1);
      const boundary = await attempt("boundary", NOW - HOUR);
      const fresh = await attempt("fresh", NOW + MINUTE);
      return { waitingConnectionId, dueGrantId, otherDueGrantId, stale, boundary, fresh };
    });

    await f.t.mutation(SYNC.housekeeping, {});
    await expectDisconnected(f);
    const current = await f.t.run((ctx) => ctx.db.get("fathomCloserConnections", ids.waitingConnectionId));
    expect(current).toMatchObject({ status: "disconnecting", currentGrantId: ids.dueGrantId });
    const jobs = await f.jobs(getFunctionName(SYNC.cleanupGrant));
    expect(jobs.map((job) => job.args[0])).toEqual([
      { grantId: ids.dueGrantId, finishConnectionId: ids.waitingConnectionId, finishRevision: 8 },
      { grantId: ids.otherDueGrantId },
    ]);
    const attempts = await f.t.run((ctx) => ctx.db.query("fathomOAuthStates").take(10));
    expect(attempts.map((attempt) => attempt._id)).toEqual([ids.boundary, ids.fresh]);
  });
});
