import migrationsTest from "@convex-dev/migrations/test";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookingHarness } from "../../tests/bookingHarness";
import { insertCloserMeeting } from "../../tests/closerPipelineFixtures";
import { harnessCloserId, insertDeal } from "../../tests/dealStageFixtures";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { migrations } from "../migrations";

const NOW = Date.parse("2026-11-27T12:00:00Z");
const EMAIL = "closer@example.com";
const WEBHOOK_URL = "https://api.fathom.ai/external/v1/webhooks/";
const migration = internal.migrations;
const shutdown = internal.fathom.legacyShutdown;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function fixture() {
  const f = await bookingHarness();
  migrationsTest.register(f.t);
  const userId = await f.t.run(harnessCloserId);
  return { ...f, userId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type MigrationRef = Exclude<Parameters<typeof migrations.cancel>[1], string>;

async function teamOwner(ctx: MutationCtx, suffix: string | number) {
  const email = `owner-${suffix}@example.com`;
  const tenantId = await ctx.db.insert("tenants", {
    companyName: `Tenant ${suffix}`, contactEmail: email, workosOrgId: `org_${suffix}`,
    status: "active", inviteExpiresAt: 0, createdBy: "test",
  });
  const userId = await ctx.db.insert("users", {
    tenantId, email, workosUserId: `owner_${suffix}`, role: "tenant_admin", isActive: true,
  });
  return { tenantId, userId };
}

function teamConnection(
  ctx: MutationCtx,
  owner: { tenantId: Id<"tenants">; userId: Id<"users"> },
  suffix: string,
  apiKey = `team-key-${suffix}`,
) {
  return ctx.db.insert("tenantFathomConnections", {
    tenantId: owner.tenantId,
    connectedByUserId: owner.userId,
    apiKey,
    keyLast4: apiKey.slice(-4),
    webhookId: `team/hook-${suffix}`,
    webhookSecret: `team-secret-${suffix}`,
    connectionStatus: "connected",
    triggeredFor: ["my_recordings"],
    connectedAt: NOW,
  });
}

async function runMigration(
  f: Fixture,
  ref: MigrationRef,
  options: { reset?: boolean; dryRun?: boolean; batchSize?: number } = {},
) {
  await f.t.mutation(migration.run, { fn: getFunctionName(ref), ...options });
  await f.t.finishAllScheduledFunctions(vi.runAllTimers);
  const [status] = await f.t.run((ctx) => migrations.getStatus(ctx, { migrations: [ref] }));
  return status;
}

const gate = "Run migrations:copyFathomRecorderNames, then migrations:assertFathomRecorderNames, first";

function mockDelete(reply: (request: Request) => Response | Promise<Response>) {
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(reply(new Request(input, init))),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function expectDelete(fetch: ReturnType<typeof mockDelete>, webhookId: string, key: string, call = 0) {
  const [input, init] = fetch.mock.calls[call];
  const request = new Request(input, init);
  expect(request.url).toBe(`${WEBHOOK_URL}${encodeURIComponent(webhookId)}`);
  expect(request.method).toBe("DELETE");
  expect(request.headers.get("X-Api-Key")).toBe(key);
  expect(request.headers.has("Authorization")).toBe(false);
}

describe("Fathom team-key shutdown", () => {
  it("deletes webhooks with their own team keys and erases credentials on 204 and 404", async () => {
    const f = await fixture();
    const ids = await f.t.run(async (ctx) => [
      await teamConnection(ctx, f, "first"),
      await teamConnection(ctx, await teamOwner(ctx, "second"), "second"),
    ]);
    const responses = new Map([["team-key-first", 204], ["team-key-second", 404]]);
    const fetch = mockDelete((request) => new Response(null, {
      status: responses.get(request.headers.get("X-Api-Key") ?? "") ?? 403,
    }));

    const initial = await f.t.query(shutdown.status, {});
    expect(initial.done).toBe(false);
    expect(initial.rows).toHaveLength(ids.length);
    expect(initial.rows).toEqual(expect.arrayContaining(
      ids.map((connectionId) => expect.objectContaining({ connectionId, keyErased: false })),
    ));
    expect(await f.t.action(shutdown.run, {})).toEqual(
      ids.map((connectionId) => ({ connectionId, outcome: "webhook_deleted" })),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expectDelete(fetch, "team/hook-first", "team-key-first");
    expectDelete(fetch, "team/hook-second", "team-key-second", 1);
    for (const id of ids) {
      const row = await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", id));
      expect(row).toMatchObject({ apiKey: "", keyLast4: "", connectionStatus: "disconnected" });
      expect(row).not.toHaveProperty("webhookSecret");
      expect(row).not.toHaveProperty("webhookId");
    }
    const status = await f.t.query(shutdown.status, {});
    expect(status).toMatchObject({
      done: true,
      rows: ids.map((connectionId) => ({ connectionId, keyErased: true })),
    });
    expect(JSON.stringify(status)).not.toMatch(/team-key-|team-secret-|apiKey|keyLast4/);
    expect(await f.t.action(shutdown.run, {})).toEqual(
      ids.map((connectionId) => ({ connectionId, outcome: "already_erased" })),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 500, "network"] as const)(
    "keeps credentials and records the next step when deletion gets %s",
    async (result) => {
      const f = await fixture();
      const connectionId = await f.t.run((ctx) => teamConnection(ctx, f, "kept"));
      const before = await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", connectionId));
      const fetch = mockDelete(() => {
        if (result === "network") throw new Error("Connection dropped");
        return new Response(null, { status: result });
      });
      const refused = result === 401 || result === 403;
      expect(await f.t.action(shutdown.run, {})).toEqual([
        { connectionId, outcome: refused ? "delete_in_fathom" : "run_again" },
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expectDelete(fetch, "team/hook-kept", "team-key-kept");
      const note = refused ? "Delete it in Fathom's API settings" : "Run legacyShutdown:run again.";
      expect(await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", connectionId)))
        .toEqual({ ...before, lastError: expect.stringContaining(note) });
      const status = await f.t.query(shutdown.status, {});
      expect(status).toMatchObject({
        done: false,
        rows: [{ connectionId, keyErased: false, note: expect.stringContaining(note) }],
      });
      expect(JSON.stringify(status)).not.toMatch(/team-key-kept|team-secret-kept|apiKey|keyLast4/);

      expect(await f.t.action(shutdown.run, { eraseKeyFor: connectionId })).toEqual([
        { connectionId, outcome: "erased" },
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
      const erased = await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", connectionId));
      expect(erased).toMatchObject({ apiKey: "", keyLast4: "" });
      expect(erased).not.toHaveProperty("webhookSecret");
      expect(erased).not.toHaveProperty("webhookId");
      expect(await f.t.query(shutdown.status, {})).toMatchObject({ done: true });
    },
  );

  it("erases only the named key by hand and still tries to delete the other webhook", async () => {
    const f = await fixture();
    const [eraseId, keepId] = await f.t.run(async (ctx) => [
      await teamConnection(ctx, f, "erase"),
      await teamConnection(ctx, await teamOwner(ctx, "keep"), "keep"),
    ]);
    const fetch = mockDelete(() => new Response(null, { status: 403 }));

    expect(await f.t.action(shutdown.run, { eraseKeyFor: eraseId })).toEqual([
      { connectionId: eraseId, outcome: "erased" },
      { connectionId: keepId, outcome: "delete_in_fathom" },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expectDelete(fetch, "team/hook-keep", "team-key-keep");
    const erased = await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", eraseId));
    const kept = await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", keepId));
    expect(erased).toMatchObject({ apiKey: "", keyLast4: "" });
    expect(erased?.webhookSecret).toBeUndefined();
    expect(kept).toMatchObject({ apiKey: "team-key-keep", webhookId: "team/hook-keep" });
  });

  it("finds and shuts down a key beyond the first 50 connection rows", async () => {
    const f = await fixture();
    const liveId = await f.t.run(async (ctx) => {
      for (let i = 0; i < 50; i++)
        await teamConnection(ctx, await teamOwner(ctx, i), `erased-${i}`, "");
      return teamConnection(ctx, await teamOwner(ctx, "still-live"), "still-live");
    });

    const status = await f.t.query(shutdown.status, {});
    expect(JSON.stringify(status)).not.toContain("team-key-still-live");
    expect.soft(status.done).toBe(false);

    const fetch = mockDelete(() => new Response(null, { status: 204 }));
    const results = await f.t.action(shutdown.run, {});
    expect.soft(results.some((row) => row.connectionId === liveId && row.outcome === "webhook_deleted"))
      .toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expectDelete(fetch, "team/hook-still-live", "team-key-still-live");
    expect(await f.t.query(shutdown.status, {})).toMatchObject({ done: true });
  });
});

async function recordingFixture(f: Fixture) {
  return f.t.run(async (ctx) => {
    const otherTenantId = await ctx.db.insert("tenants", {
      companyName: "Other tenant",
      contactEmail: "other@example.com",
      workosOrgId: "org_other",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
    });
    const addRosterName = (tenantId: Id<"tenants">, email: string, name: string) =>
      ctx.db.insert("fathomOrgMembers", { tenantId, email, name, ignored: false, lastSyncedAt: NOW });
    await addRosterName(otherTenantId, EMAIL, "Wrong tenant");
    await addRosterName(f.tenantId, EMAIL, "  Name from roster  ");
    await addRosterName(f.tenantId, "blank@example.com", "   ");
    const connectionId = await teamConnection(ctx, f, "legacy");
    const opportunityId = await insertDeal(ctx, {
      tenantId: f.tenantId,
      status: "scheduled",
      fields: { assignedCloserId: f.userId },
    });
    const meetingId = await insertCloserMeeting(ctx, {
      tenantId: f.tenantId, opportunityId, closerId: f.userId, status: "held", scheduledAt: NOW,
    });
    const rawEventId = await ctx.db.insert("fathomWebhookEvents", {
      tenantId: f.tenantId, connectionId, webhookMessageId: "legacy-recording",
      receivedAt: NOW, status: "processed", payload: "",
    });
    const transcriptStorageId = await ctx.storage.store(new Blob(["Existing transcript"]));
    const base = {
      tenantId: f.tenantId,
      recordedByEmail: " CLOSER@EXAMPLE.COM ",
      url: "https://fathom.video/calls/1",
      shareUrl: "https://fathom.video/share/one",
      title: "Existing sales call",
      recordingStartAt: NOW,
      recordingEndAt: NOW + 1_800_000,
      inviteeEmails: ["buyer@example.com"],
      matchStatus: "unmatched",
      createdAt: NOW,
    } satisfies Omit<Doc<"callRecordings">, "_id" | "_creationTime" | "fathomRecordingId">;
    const recordingId = await ctx.db.insert("callRecordings", {
      ...base, fathomRecordingId: 1, connectionId, rawEventId, meetingId,
      recordedByUserId: f.userId,
      meetingTitle: "Booked call",
      scheduledStartAt: NOW,
      scheduledEndAt: NOW + 1_800_000,
      summaryMarkdown: "# Existing summary",
      actionItems: [{ description: "Follow up", assigneeEmail: EMAIL, timestamp: "00:00:05" }],
      transcriptStorageId,
      transcriptLanguage: "en",
      transcriptLineCount: 1,
      transcriptExpiresAt: NOW + 90 * 86_400_000,
      matchStatus: "matched",
      matchMethod: "manual",
      matchedAt: NOW,
      matchedByUserId: f.userId,
    });
    const alreadyNamed = await ctx.db.insert("callRecordings", {
      ...base, fathomRecordingId: 2, connectionId, recorderDisplayName: "Name from Fathom",
    });
    const noRoster = await ctx.db.insert("callRecordings", {
      ...base, fathomRecordingId: 3, recordedByEmail: "absent@example.com",
    });
    const blankRoster = await ctx.db.insert("callRecordings", {
      ...base, fathomRecordingId: 4, recordedByEmail: "blank@example.com",
    });
    await ctx.db.insert("callInsightRuns", {
      tenantId: f.tenantId, recordingId, meetingId, purpose: "serve", generation: 1,
      inputKey: "existing-insights", trigger: "recording_matched", kind: "full",
      status: "answered", attempt: 1, receipts: [], createdAt: NOW,
      config: {
        model: "existing-model", promptVersion: "v1", taxonomyVersion: "v2",
        thresholdsVersion: "v3", itemCheck: true,
      },
    });
    await ctx.db.insert("secondOpinions", {
      tenantId: f.tenantId, recordingId, meetingId, closerUserId: f.userId,
      trigger: "recording_matched", record: { kind: "call_back" },
      inputKey: "existing-opinion", model: "existing-model", verdict: "agrees",
      status: "answered", attempts: 1, createdAt: NOW, answeredAt: NOW,
    });
    return { recordingId, alreadyNamed, noRoster, blankRoster, transcriptStorageId };
  });
}

describe("Fathom data migrations", () => {
  it("backs up tenant-scoped recorder names and gates connection and roster removal on the latest successful assert", async () => {
    const f = await fixture();
    const ids = await recordingFixture(f);
    const snapshot = () => f.t.run(async (ctx) => ({
      recordings: await ctx.db.query("callRecordings").take(10),
      insights: await ctx.db.query("callInsightRuns").take(10),
      opinions: await ctx.db.query("secondOpinions").take(10),
      roster: await ctx.db.query("fathomOrgMembers").take(10),
      transcript: await ctx.db.system.get("_storage", ids.transcriptStorageId),
    }));
    const before = await snapshot();
    expect(before.transcript?.sha256).toEqual(expect.any(String));

    expect((await runMigration(f, migration.assertFathomRecorderNames)).error)
      .toContain("lacks the roster's recorder name");
    expect((await runMigration(f, migration.unsetRecordingConnectionIds)).error).toContain(gate);
    expect((await runMigration(f, migration.deleteFathomRoster)).error).toContain(gate);
    expect(await snapshot()).toEqual(before);

    expect(await runMigration(f, migration.copyFathomRecorderNames, { dryRun: true }))
      .toMatchObject({ state: "unknown", processed: 0 });
    expect(await snapshot()).toEqual(before);

    vi.setSystemTime(NOW + 1_000);
    expect((await runMigration(f, migration.copyFathomRecorderNames)).state).toBe("success");
    const copied = {
      ...before,
      recordings: before.recordings.map((recording) => recording._id === ids.recordingId
        ? { ...recording, recorderDisplayName: "Name from roster" }
        : recording),
    };
    expect(await snapshot()).toEqual(copied);
    expect((await runMigration(f, migration.unsetRecordingConnectionIds, { reset: true })).error)
      .toContain(gate);
    expect((await runMigration(f, migration.deleteFathomRoster, { reset: true })).error)
      .toContain(gate);

    vi.setSystemTime(NOW + 2_000);
    expect((await runMigration(f, migration.assertFathomRecorderNames, { reset: true })).state)
      .toBe("success");
    vi.setSystemTime(NOW + 3_000);
    expect((await runMigration(f, migration.copyFathomRecorderNames, { reset: true })).state)
      .toBe("success");
    expect((await runMigration(f, migration.unsetRecordingConnectionIds, { reset: true })).error)
      .toContain(gate);
    expect((await runMigration(f, migration.deleteFathomRoster, { reset: true })).error)
      .toContain(gate);
    expect(await snapshot()).toEqual(copied);

    vi.setSystemTime(NOW + 4_000);
    expect((await runMigration(f, migration.assertFathomRecorderNames, { reset: true })).state)
      .toBe("success");
    expect((await runMigration(f, migration.unsetRecordingConnectionIds, { reset: true })).state)
      .toBe("success");
    expect((await runMigration(f, migration.assertNoRecordingConnectionIds)).state).toBe("success");
    const unlinked = {
      ...copied,
      recordings: copied.recordings.map(({ connectionId: _connectionId, ...row }) => row),
    };
    expect(await snapshot()).toEqual(unlinked);
    expect((await runMigration(f, migration.deleteFathomRoster, { reset: true })).state)
      .toBe("success");
    expect(await snapshot()).toEqual({ ...unlinked, roster: [] });
  });

  it("resumes a stopped name backfill from the saved batch", async () => {
    const f = await fixture();
    const { recordingId } = await recordingFixture(f);
    const ref = migration.copyFathomRecorderNames;
    await f.t.mutation(migration.run, { fn: getFunctionName(ref), batchSize: 1 });
    const stopped = await f.t.run((ctx) => migrations.cancel(ctx, ref));
    expect(stopped).toMatchObject({ state: "canceled", processed: 1, isDone: false });
    expect(await f.t.run((ctx) => ctx.db.get("callRecordings", recordingId)))
      .toMatchObject({ recorderDisplayName: "Name from roster" });
    expect(await runMigration(f, ref, { batchSize: 1 }))
      .toMatchObject({ state: "success", processed: 4, isDone: true });
  });

  it("preserves dropped traces and per-closer receipts while deleting other legacy receipts and payloads", async () => {
    const f = await fixture();
    const seeded = await f.t.run(async (ctx) => {
      const connectionId = await teamConnection(ctx, f, "legacy");
      const closerConnectionId = await ctx.db.insert("fathomCloserConnections", {
        tenantId: f.tenantId, userId: f.userId, revision: 1, status: "active",
      });
      const grantId = await ctx.db.insert("fathomGrants", {
        tenantId: f.tenantId, userId: f.userId, connectionId: closerConnectionId,
        state: "active", grantKey: "test-closer", tokenVersion: 1, liveWatermark: NOW, historyEpoch: 1,
      });
      const add = (fields: Partial<Doc<"fathomWebhookEvents">> & Pick<Doc<"fathomWebhookEvents">, "status">) =>
        ctx.db.insert("fathomWebhookEvents", {
          tenantId: f.tenantId, receivedAt: NOW, webhookMessageId: fields.status, payload: "",
          ...fields,
        });
      const traceId = await add({
        status: "dropped", connectionId, holdUntil: NOW + 1_000,
        droppedRecordedByEmail: EMAIL, droppedRecordingStartAt: NOW, droppedRecordingEndAt: NOW + 100,
        processedAt: NOW, error: "internal recording",
      });
      const deleted = [];
      for (const status of ["pending", "processed", "failed", "held"] as const) {
        const payloadStorageId = await ctx.storage.store(new Blob([status]));
        const id = await add({
          status, payloadStorageId,
          ...(status === "held" ? {} : { connectionId }),
        });
        deleted.push({ id, payloadStorageId });
      }
      const holdOnlyBlob = await ctx.storage.store(new Blob(["Old hold-only payload"]));
      const holdOnlyId = await add({
        status: "failed", webhookMessageId: "hold-only",
        holdUntil: NOW + 1_000, payloadStorageId: holdOnlyBlob,
      });
      deleted.push({ id: holdOnlyId, payloadStorageId: holdOnlyBlob });
      const ownBlob = await ctx.storage.store(new Blob(["closer payload"]));
      const own = await add({ status: "pending", grantId, webhookMessageId: "closer", payloadStorageId: ownBlob });
      return {
        trace: (await ctx.db.get("fathomWebhookEvents", traceId))!,
        own: (await ctx.db.get("fathomWebhookEvents", own))!,
        ownBlob,
        deleted,
      };
    });

    expect((await runMigration(f, migration.assertNoLegacyReceipts)).error).toContain("still a team-key receipt");
    expect((await runMigration(f, migration.retireLegacyFathomReceipts, { batchSize: 2 })).state)
      .toBe("success");
    expect((await runMigration(f, migration.assertNoLegacyReceipts, { reset: true })).state)
      .toBe("success");
    const { connectionId: _connectionId, holdUntil: _holdUntil, ...trace } = seeded.trace;
    expect(await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(10)))
      .toEqual([trace, seeded.own]);
    const storage = await f.t.run((ctx) => ctx.db.system.query("_storage").take(10));
    expect(storage.map((blob) => blob._id)).toEqual([seeded.ownBlob]);
    expect(await f.t.run(async (ctx) => (await ctx.storage.get(seeded.ownBlob))?.text()))
      .toBe("closer payload");
    for (const { id, payloadStorageId } of seeded.deleted) {
      expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", id))).toBeNull();
      expect(await f.t.run((ctx) => ctx.storage.get(payloadStorageId))).toBeNull();
    }
  });

  it("keeps live team keys, requires both legacy tables to empty, and lets an old deletion use its queued key", async () => {
    const f = await fixture();
    const { liveId, erasedId } = await f.t.run(async (ctx) => {
      await ctx.db.insert("fathomOrgMembers", {
        tenantId: f.tenantId, email: EMAIL, ignored: false, lastSyncedAt: NOW,
      });
      return {
        liveId: await teamConnection(ctx, f, "live"),
        erasedId: await teamConnection(ctx, await teamOwner(ctx, "erased"), "erased", ""),
      };
    });
    const assertEmpty = () => f.t.query(migration.assertLegacyFathomTablesEmpty, {});
    await expect(assertEmpty()).rejects.toThrow("roster yes, team-key rows yes");
    expect((await runMigration(f, migration.copyFathomRecorderNames)).state).toBe("success");
    vi.setSystemTime(NOW + 1_000);
    expect((await runMigration(f, migration.assertFathomRecorderNames)).state).toBe("success");
    expect((await runMigration(f, migration.deleteLegacyFathomConnections)).state).toBe("success");
    expect(await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", erasedId))).toBeNull();
    expect(await f.t.run((ctx) => ctx.db.get("tenantFathomConnections", liveId)))
      .toMatchObject({ apiKey: "team-key-live" });
    expect((await runMigration(f, migration.deleteFathomRoster)).state).toBe("success");
    await expect(assertEmpty()).rejects.toThrow("roster no, team-key rows yes");
    await f.t.action(shutdown.run, { eraseKeyFor: liveId });
    expect((await runMigration(f, migration.deleteLegacyFathomConnections, { reset: true })).state)
      .toBe("success");
    expect(await assertEmpty()).toBeNull();

    const fetch = mockDelete(() => new Response(null, { status: 204 }));
    await f.t.action(internal.fathom.maintenance.deleteWebhook, {
      connectionId: liveId, apiKey: "queued-team-key", webhookId: "old/webhook", attempt: 0,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expectDelete(fetch, "old/webhook", "queued-team-key");
    expect(await assertEmpty()).toBeNull();
  });
});

describe("legacy Fathom webhook deletion", () => {
  it.each([
    { status: 429, retryAfter: "90", delay: 90_000 },
    { status: 503, retryAfter: "5", delay: 60_000 },
    { status: 400, retryAfter: "90", delay: null },
    { status: 401, retryAfter: "90", delay: null },
    { status: 403, retryAfter: "90", delay: null },
    { status: 404, retryAfter: "90", delay: null },
  ])("handles HTTP $status using the queued key after its row is gone", async ({ status, retryAfter, delay }) => {
    const f = await fixture();
    const connectionId = await f.t.run(async (ctx) => {
      const id = await teamConnection(ctx, f, "deleted");
      await ctx.db.delete("tenantFathomConnections", id);
      return id;
    });
    const fetch = mockDelete(() => new Response(null, { status, headers: { "Retry-After": retryAfter } }));
    const args = { connectionId, apiKey: "queued-team-key", webhookId: "old/webhook", attempt: 0 };
    await f.t.action(internal.fathom.maintenance.deleteWebhook, args);
    expect(fetch).toHaveBeenCalledTimes(1);
    expectDelete(fetch, args.webhookId, args.apiKey);
    const jobs = await f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(10));
    expect(jobs).toEqual(delay === null ? [] : [expect.objectContaining({
      name: "fathom/maintenance:deleteWebhook",
      args: [{ ...args, attempt: 1 }],
      scheduledTime: NOW + delay,
      state: { kind: "pending" },
    })]);
  });
});
