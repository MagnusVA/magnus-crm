import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY, HOUR, insertCloserMeeting } from "../../tests/closerPipelineFixtures";
import { insertDeal } from "../../tests/dealStageFixtures";
import { registerComponents } from "../../tests/bookingHarness";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import schema from "../schema";
import { convexTestModules } from "../test.setup";

const NOW = Date.parse("2026-03-11T12:00:00Z");
const START = Date.parse("2026-02-25T09:00:00Z");
const END = Date.parse("2026-03-11T08:00:00Z");
const MINUTE = 60_000;
const EMAIL = "closer@example.com";
const ALTERNATE = "closer@fathom.example";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function fixture() {
  const t = convexTest({ schema, modules: convexTestModules, transactionLimits: true });
  registerComponents(t);
  const ids = await t.run(async (ctx) => {
    const tenantId = await ctx.db.insert("tenants", {
      companyName: "Coverage test",
      contactEmail: "owner@example.com",
      workosOrgId: "org_test",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
      businessDay: { timeZone: "America/New_York", dayStartHour: 4 },
    });
    const user = (workosUserId: string, email: string, role: Doc<"users">["role"]) =>
      ctx.db.insert("users", { tenantId, workosUserId, email, role, isActive: true });
    const closerId = await user("user_closer", EMAIL, "closer");
    const otherId = await user("user_other", "other@example.com", "closer");
    await user("user_admin", "admin@example.com", "tenant_admin");
    const opportunityId = await insertDeal(ctx, {
      tenantId,
      status: "scheduled",
      fields: { assignedCloserId: closerId },
    });
    return { tenantId, closerId, otherId, opportunityId };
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

async function meeting(
  ctx: MutationCtx,
  f: Fixture,
  scheduledAt: number,
  status: Doc<"meetings">["status"] = "held",
  closerId = f.closerId,
) {
  return insertCloserMeeting(ctx, {
    tenantId: f.tenantId,
    opportunityId: f.opportunityId,
    closerId,
    scheduledAt,
    status,
  });
}

async function recording(
  ctx: MutationCtx,
  f: Fixture,
  fathomRecordingId: number,
  args: {
    userId?: Id<"users">;
    meetingId?: Id<"meetings">;
    at: number;
  },
) {
  return ctx.db.insert("callRecordings", {
    tenantId: f.tenantId,
    recordedByUserId: args.userId ?? f.closerId,
    recordedByEmail: EMAIL,
    meetingId: args.meetingId,
    fathomRecordingId,
    url: `https://fathom.video/calls/${fathomRecordingId}`,
    shareUrl: `https://fathom.video/share/${fathomRecordingId}`,
    title: "Sales call",
    recordingStartAt: args.at,
    recordingEndAt: args.at + 30 * MINUTE,
    inviteeEmails: [],
    matchStatus: args.meetingId ? "matched" : "unmatched",
    createdAt: args.at,
  });
}

async function connect(f: Fixture) {
  return f.t.run(async (ctx) => {
    const connectionId = await ctx.db.insert("fathomCloserConnections", {
      tenantId: f.tenantId,
      userId: f.closerId,
      status: "active",
      revision: 1,
      connectedAt: NOW,
      lastSyncedAt: NOW,
    });
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId: f.tenantId,
      userId: f.closerId,
      connectionId,
      state: "active",
      grantKey: "never-return-grant-key",
      accessTokenEnc: "never-return-ciphertext",
      tokenVersion: 1,
      liveWatermark: NOW,
      historyEpoch: 1,
    });
    await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
    return { connectionId, grantId };
  });
}

describe("Fathom recording rate", () => {
  it("uses the completed tenant business days across DST and counts only held meetings with the closer's own match", async () => {
    const f = await fixture();
    const { manual, own } = await f.t.run(async (ctx) => {
      const first = await meeting(ctx, f, START);
      const last = await meeting(ctx, f, END - 1);
      const wrongRecorder = await meeting(ctx, f, END - HOUR);
      const manual = await meeting(ctx, f, END - 2 * HOUR);
      const pending = await meeting(ctx, f, END - 3 * HOUR, "scheduled");
      const noShow = await meeting(ctx, f, END - 4 * HOUR, "no_show");
      const canceled = await meeting(ctx, f, END - 5 * HOUR, "canceled");
      for (const outside of [START - 1, END]) await meeting(ctx, f, outside);
      await meeting(ctx, f, END - 6 * HOUR, "held", f.otherId);
      const inProgress = await meeting(ctx, f, END - 2, "scheduled");
      await ctx.db.patch("meetings", inProgress, { durationMinutes: 300 });
      await recording(ctx, f, 1, { meetingId: first, at: START });
      await recording(ctx, f, 2, { meetingId: last, at: END - 1 });
      await recording(ctx, f, 3, { meetingId: wrongRecorder, userId: f.otherId, at: END - HOUR });
      for (const [i, meetingId] of [pending, noShow, canceled].entries())
        await recording(ctx, f, 4 + i, { meetingId, at: END - (3 + i) * HOUR });
      const own = await recording(ctx, f, 7, { at: END - 2 * HOUR });
      return { manual, own };
    });
    expect(await f.closer.query(api.fathom.coverage.mine, { now: NOW })).toEqual({
      rate: { held: 4, recorded: 2, partial: false, provisional: false },
    });
    await f.admin.mutation(api.fathom.recordings.attach, { recordingId: own, meetingId: manual });
    const rate = { held: 4, recorded: 3, partial: false, provisional: false };
    expect(await f.closer.query(api.fathom.coverage.mine, { now: NOW })).toEqual({ rate });
    const result = await f.admin.query(api.fathom.coverage.closers, { now: NOW });
    expect(result.window).toMatchObject({ start: START, end: END });
    expect(result.window.label).toContain("Feb 25");
    expect(result.totals).toMatchObject({ closers: 2, held: 5, recorded: 3 });
    expect(result.rows.find((row) => row.userId === f.closerId)).toMatchObject({
      rate,
      signals: { noResultLogged: 1 },
    });
  });

  it("keeps counts for the scanned meetings and reports partial when the meeting read is capped", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      for (let i = 0; i < 201; i++) {
        const at = START + i * MINUTE;
        const meetingId = await meeting(ctx, f, at);
        if (i === 200) await recording(ctx, f, 1, { meetingId, at });
      }
    });
    expect(await f.closer.query(api.fathom.coverage.mine, { now: NOW })).toEqual({
      rate: { held: 200, recorded: 1, partial: true, provisional: false },
    });
    expect(await f.admin.query(api.fathom.coverage.closers, { now: NOW })).toMatchObject({
      capped: true,
      rows: expect.arrayContaining([
        expect.objectContaining({ userId: f.closerId, rate: expect.objectContaining({ partial: true }) }),
        expect.objectContaining({ userId: f.otherId, rate: expect.objectContaining({ partial: false }) }),
      ]),
    });
  });

  it("is provisional during history, stale active sync, or an approvable candidate's first three business dates", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await connect(f);
    const rate = () => f.closer.query(api.fathom.coverage.mine, { now: NOW }).then((r) => r.rate.provisional);
    const setConnection = (fields: Partial<Doc<"fathomCloserConnections">>) =>
      f.t.run((ctx) => ctx.db.patch("fathomCloserConnections", connectionId, fields));
    const setGrant = (fields: Partial<Doc<"fathomGrants">>) =>
      f.t.run((ctx) => ctx.db.patch("fathomGrants", grantId, fields));
    expect(await rate()).toBe(false);
    await setGrant({ history: { fromMs: START, toMs: NOW, emails: [EMAIL], epoch: 1, startedAt: NOW } });
    expect(await rate()).toBe(true);
    await setGrant({ history: undefined });
    await setConnection({ lastSyncedAt: NOW - 90 * MINUTE });
    expect(await rate()).toBe(false);
    await setConnection({ lastSyncedAt: NOW - 90 * MINUTE - 1 });
    expect(await rate()).toBe(true);
    await setConnection({ status: "needs_reconnect" });
    expect(await rate()).toBe(false);
    await setConnection({ status: "active", lastSyncedAt: NOW });
    const candidate = { email: ALTERNATE, matchedOwnMeeting: true };
    const cutoff = Date.parse("2026-03-09T08:00:00Z");
    await setGrant({ candidate: { ...candidate, seenAt: cutoff - 1 } });
    expect(await rate()).toBe(false);
    await setGrant({ candidate: { ...candidate, seenAt: cutoff } });
    expect(await rate()).toBe(true);
    await setGrant({ candidate: { ...candidate, email: "other@example.com", seenAt: cutoff } });
    expect(await rate()).toBe(false);
  });

  it("reports bounded signals and explains misses using only the closer's recordings and recent internal traces", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await connect(f);
    const ids = await f.t.run(async (ctx) => {
      await ctx.db.patch("fathomCloserConnections", connectionId, { accountEmail: ALTERNATE });
      await ctx.db.patch("fathomGrants", grantId, { otherRecorderDrops: 3 });
      const internalAt = NOW - DAY;
      const unmatchedAt = NOW - 2 * DAY;
      const absentAt = NOW - 3 * DAY;
      const oldAt = NOW - 8 * DAY;
      const internal = await meeting(ctx, f, internalAt);
      const unmatched = await meeting(ctx, f, unmatchedAt);
      const absent = await meeting(ctx, f, absentAt);
      const old = await meeting(ctx, f, oldAt);
      await recording(ctx, f, 1, { at: unmatchedAt + 30 * MINUTE });
      await recording(ctx, f, 2, { at: absentAt, userId: f.otherId });
      const drop = (webhookMessageId: string, email: string, at: number, receivedAt: number) =>
        ctx.db.insert("fathomWebhookEvents", {
          tenantId: f.tenantId,
          webhookMessageId,
          receivedAt,
          status: "dropped",
          payload: "",
          droppedRecordedByEmail: email,
          droppedRecordingStartAt: at,
          droppedRecordingEndAt: at + 30 * MINUTE,
        });
      await drop("webhook", ALTERNATE.toUpperCase(), internalAt, internalAt);
      await drop("sync", ALTERNATE, internalAt, internalAt + HOUR);
      await drop("magnus-email", EMAIL, internalAt - HOUR, internalAt);
      await drop("other-closer", "other@example.com", absentAt, absentAt);
      await drop("old-recording", EMAIL, oldAt, NOW - HOUR);
      await drop("old-receipt", EMAIL, oldAt - HOUR, oldAt);
      for (const [webhookMessageId, status, receiptGrantId] of [
        ["failed", "failed", grantId],
        ["pending", "pending", grantId],
        ["legacy", "failed", undefined],
      ] as const) {
        await ctx.db.insert("fathomWebhookEvents", {
          tenantId: f.tenantId, grantId: receiptGrantId, webhookMessageId, status,
          receivedAt: NOW - HOUR, payload: "",
        });
      }
      return { internal, unmatched, absent, old };
    });
    const result = await f.admin.query(api.fathom.coverage.closers, { now: NOW });
    expect(result.capped).toBe(false);
    expect(result.rows.find((row) => row.userId === f.closerId)?.signals).toEqual({
      markedInternal7d: 3, unmatched: 1, failedReceipts: 1, noResultLogged: 0, otherRecorderDrops: 3,
    });
    expect(JSON.stringify(result)).not.toContain("never-return-");
    const misses = await f.admin.query(api.fathom.coverage.misses, { now: NOW, userId: f.closerId });
    expect(misses.capped).toBe(false);
    expect(misses.misses).toEqual([
      expect.objectContaining({ meetingId: ids.internal, reason: "marked_internal" }),
      expect.objectContaining({ meetingId: ids.unmatched, reason: "unmatched_recording" }),
      expect.objectContaining({ meetingId: ids.absent, reason: "no_recording" }),
      expect.objectContaining({ meetingId: ids.old, reason: "unknown_older" }),
    ]);
  });

  it("limits a closer to their own rate and keeps the team and misses reads admin-only", async () => {
    const f = await fixture();
    await f.t.run((ctx) => meeting(ctx, f, START, "held", f.otherId));
    expect((await f.closer.query(api.fathom.coverage.mine, { now: NOW })).rate.held).toBe(0);
    expect((await f.other.query(api.fathom.coverage.mine, { now: NOW })).rate.held).toBe(1);
    await expect(f.closer.query(api.fathom.coverage.closers, { now: NOW })).rejects.toThrow("Insufficient permissions");
    await expect(f.closer.query(api.fathom.coverage.misses, { now: NOW, userId: f.otherId })).rejects.toThrow("Insufficient permissions");
  });
});
