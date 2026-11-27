import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../_generated/api";
import {
  callInsightsHarness,
  gatewayFetch,
} from "../../tests/callInsightsHarness";
import { queueRead } from "./trigger";

vi.mock("convex/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("convex/server")>()),
  getServiceToken: vi.fn(async () => "test-token"),
}));
vi.mock("../auth", () => ({ authKit: { registerRoutes: () => {} } }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-03T18:00:00Z"));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function internalCall(recorderEmail: string) {
  const f = await callInsightsHarness({ settings: null });
  const fetch = vi.fn(() => {
    throw new Error("Unexpected network request");
  });
  vi.stubGlobal("fetch", fetch);
  const grantId = await f.t.run(async (ctx) => {
    const connectionId = await ctx.db.insert("fathomCloserConnections", {
      tenantId: f.tenantId,
      userId: f.closerId,
      revision: 1,
      status: "active",
    });
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId: f.tenantId,
      userId: f.closerId,
      connectionId,
      grantKey: "trace-test",
      state: "active",
      tokenVersion: 1,
      liveWatermark: Date.now(),
      historyEpoch: 0,
    });
    await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
    return grantId;
  });
  const start = Date.now() - 60 * 60_000;
  const end = Date.now();
  const data = {
    recording_id: 42,
    title: "Internal call",
    meeting_title: "Internal",
    url: "https://fathom.video/calls/42",
    share_url: "https://fathom.video/share/42",
    recorded_by: { email: recorderEmail },
    recording_start_time: new Date(start).toISOString(),
    recording_end_time: new Date(end).toISOString(),
    scheduled_start_time: new Date(start).toISOString(),
    scheduled_end_time: new Date(end).toISOString(),
    calendar_invitees_domains_type: "only_internal",
    calendar_invitees: [{ email: "kim@example.com", is_external: false }],
    transcript: [],
    default_summary: null,
    action_items: [],
  };
  const payloadStorageId = await f.t.run((ctx) => ctx.storage.store(
    new Blob([JSON.stringify(data)], { type: "application/json" }),
  ));
  expect(await f.t.mutation(internal.fathom.ingest.receive, {
    grantId,
    webhookMessageId: `oauth:${grantId}:trace-event`,
    payloadStorageId,
  })).toBe(true);
  const [receipt] = await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(2));
  await f.t.action(internal.fathom.ingest.process, { eventId: receipt._id });
  expect(fetch).not.toHaveBeenCalled();
  expect(await f.t.run((ctx) => ctx.db.system.get("_storage", payloadStorageId))).toBeNull();
  expect(
    (await f.t.run((ctx) => ctx.db.query("callRecordings").take(2))).map((recording) => recording._id),
  ).toEqual([f.recordingId]);
  return { ...f, grantId, receipt, start, end };
}

describe("dropped recording traces", () => {
  it("keeps the closer's internal-only recording trace until the seven-day purge", async () => {
    const f = await internalCall(" Kim@Example.com ");
    const readReceipt = () => f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", f.receipt._id));
    const trace = await readReceipt();
    expect(trace).toMatchObject({
      status: "dropped",
      payload: "",
      droppedRecordedByEmail: "kim@example.com",
      droppedRecordingStartAt: f.start,
      droppedRecordingEndAt: f.end,
    });
    expect(trace?.payloadStorageId).toBeUndefined();
    expect(trace?.nextAttemptAt).toBeUndefined();

    const sevenDays = 7 * 86_400_000;
    vi.setSystemTime(f.receipt.receivedAt + sevenDays - 1);
    await f.t.mutation(internal.fathom.maintenance.purge, {});
    expect(await readReceipt()).toEqual(trace);

    vi.setSystemTime(f.receipt.receivedAt + sevenDays + 1);
    await f.t.mutation(internal.fathom.maintenance.purge, {});
    expect(await readReceipt()).toBeNull();
  });

  it.each([
    { description: "a candidate", email: "unknown@example.net", candidate: true },
    { description: "another recorder", email: "other@example.com", candidate: false },
  ])("keeps no internal-call trace for $description", async ({ email, candidate }) => {
    const f = await internalCall(email);
    const grant = await f.t.run((ctx) => ctx.db.get("fathomGrants", f.grantId));
    if (candidate) expect(grant?.candidate?.email).toBe(email);
    else expect(grant?.otherRecorderDrops).toBe(1);
    expect(await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(5))).toEqual([]);
  });
});

describe("transcript retention", () => {
  it.each(["expires_at", "legacy"] as const)(
    "schedules quote purging when the %s retention path deletes a transcript",
    async (path) => {
      const f = await callInsightsHarness({ settings: { suggestions: "on" } });
      vi.stubGlobal("fetch", vi.fn(gatewayFetch().fetchImpl));
      await f.t.run((ctx) =>
        queueRead(ctx, {
          recordingId: f.recordingId,
          trigger: "recording_matched",
        }),
      );
      await f.t.finishAllScheduledFunctions(vi.runAllTimers);
      const run = await f.t.run((ctx) =>
        ctx.db.query("callInsightRuns").take(1),
      );
      expect(run[0].items?.some((item) => item.quote.length > 0)).toBe(true);
      const storageId = await f.t.run(async (ctx) => {
        const recording = await ctx.db.get("callRecordings", f.recordingId);
        if (!recording?.transcriptStorageId)
          throw new Error("Missing transcript");
        await ctx.db.patch(
          "callRecordings",
          f.recordingId,
          path === "legacy"
            ? {
                transcriptExpiresAt: undefined,
                createdAt: Date.now() - 91 * 86_400_000,
              }
            : { transcriptExpiresAt: Date.now() - 1 },
        );
        return recording.transcriptStorageId;
      });
      await f.t.mutation(internal.fathom.maintenance.purge, {});
      expect(await f.t.run((ctx) => ctx.storage.get(storageId))).toBeNull();
      expect(
        await f.t.run((ctx) => ctx.db.get("callRecordings", f.recordingId)),
      ).toMatchObject({ transcriptDeletedAt: Date.now() });
      const scheduled = await f.t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").take(100),
      );
      expect(
        scheduled.some(
          (job) =>
            job.name === "callInsights/maintenance:purgeRecording" &&
            job.args[0]?.recordingId === f.recordingId,
        ),
      ).toBe(true);
      await f.t.finishAllScheduledFunctions(vi.runAllTimers);
      const purged = await f.t.run((ctx) =>
        ctx.db.get("callInsightRuns", run[0]._id),
      );
      expect(purged?.quotesPurgedAt).toBeDefined();
      expect(
        purged?.items?.map((item) => [
          item.category,
          item.statement,
          item.quote,
        ]),
      ).toEqual([
        ["partner", "", ""],
        ["personal_income", "", ""],
      ]);
      expect(purged?.result?.quotes.length).toBeGreaterThan(0);
      expect(purged?.result?.quotes.every((quote) => quote.quote === "")).toBe(
        true,
      );
      const state = await f.t.run((ctx) =>
        ctx.db
          .query("resultSuggestionStates")
          .withIndex("by_meetingId", (q) => q.eq("meetingId", f.meetingId))
          .first(),
      );
      expect(state?.quotes.every((quote) => quote.quote === "")).toBe(true);
      expect(state?.quotesPurgedAt).toBeDefined();
    },
  );
});
