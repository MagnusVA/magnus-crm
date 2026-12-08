import rateLimiter from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import type { FunctionArgs } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getErrorCode } from "../../lib/errors";
import { qualifiedLifecycle, registerComponents } from "../../tests/bookingHarness";
import { insertRecording } from "../../tests/fathomRuleFixtures";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { partsOf } from "./parts";

vi.mock("convex/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("convex/server")>()),
  getServiceToken: vi.fn(async () => "test-token"),
}));
vi.mock("../auth", () => ({ authKit: { registerRoutes: () => {} } }));

const MIN = 60_000;
const NOW = Date.parse("2026-11-03T18:00:00Z");
const START = NOW - 2 * 60 * MIN;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function fixture() {
  const t = convexTest({ schema, modules: convexTestModules });
  registerComponents(t);
  rateLimiter.register(t);
  const ids = await t.run(async (ctx) => {
    const tenant = (workosOrgId: string) =>
      ctx.db.insert("tenants", {
        companyName: "Test",
        contactEmail: "owner@example.com",
        workosOrgId,
        status: "active",
        inviteExpiresAt: 0,
        createdBy: "test",
      });
    const tenantId = await tenant("org_test");
    const elsewhereId = await tenant("org_elsewhere");
    const user = (
      tenantId: Id<"tenants">,
      email: string,
      workosUserId: string,
      role: "closer" | "tenant_admin",
    ) => ctx.db.insert("users", { tenantId, email, workosUserId, role, isActive: true, fullName: email });
    const closerId = await user(tenantId, "closer@example.com", "user_closer", "closer");
    const otherId = await user(tenantId, "other@example.com", "user_other", "closer");
    const adminId = await user(tenantId, "admin@example.com", "user_admin", "tenant_admin");
    await user(elsewhereId, "far@example.com", "user_far", "tenant_admin");
    return { tenantId, closerId, otherId, adminId };
  });
  const f = {
    t,
    ...ids,
    closer: t.withIdentity({ subject: "user_closer", org_id: "org_test" }),
    other: t.withIdentity({ subject: "user_other", org_id: "org_test" }),
    admin: t.withIdentity({ subject: "user_admin", org_id: "org_test" }),
    far: t.withIdentity({ subject: "user_far", org_id: "org_elsewhere" }),
  };
  return { ...f, danaId: await meeting(f, "Dana Whitfield", START), ruiId: await meeting(f, "Rui Almeida", START + 45 * MIN) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type As = Fixture["closer"];

async function meeting(f: { t: ReturnType<typeof convexTest>; tenantId: Id<"tenants">; closerId: Id<"users"> }, name: string, at: number) {
  return f.t.run(async (ctx) => {
    const leadId = await ctx.db.insert("leads", {
      tenantId: f.tenantId,
      status: "active",
      fullName: name,
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...qualifiedLifecycle(NOW),
    });
    const opportunityId = await ctx.db.insert("opportunities", {
      tenantId: f.tenantId,
      leadId,
      assignedCloserId: f.closerId,
      stage: "booked",
      outcome: "open",
      createdAt: NOW,
      updatedAt: NOW,
    });
    return ctx.db.insert("meetings", {
      tenantId: f.tenantId,
      opportunityId,
      assignedCloserId: f.closerId,
      calendlyEventUri: `event-${opportunityId}`,
      calendlyInviteeUri: `invitee-${opportunityId}`,
      scheduledAt: at,
      durationMinutes: 45,
      status: "held",
      createdAt: NOW,
      leadName: name,
    });
  });
}

let next = 100;
/** A recording of the closer's, with these fields on top of an unmatched row. */
const recording = (f: Fixture, fields: Partial<Doc<"callRecordings">> = {}) =>
  f.t.run(async (ctx) => {
    const id = await insertRecording(ctx, { tenantId: f.tenantId, userId: f.closerId, fathomRecordingId: ++next, at: START, minutes: 90 });
    await ctx.db.patch("callRecordings", id, fields);
    return id;
  });
const row = (f: Fixture, id: Id<"callRecordings">) => f.t.run(async (ctx) => (await ctx.db.get("callRecordings", id))!);
const opinion = (f: Fixture, meetingId: Id<"meetings">, recordingId: Id<"callRecordings">) =>
  f.t.run((ctx) =>
    ctx.db.insert("secondOpinions", {
      tenantId: f.tenantId,
      meetingId,
      recordingId,
      closerUserId: f.closerId,
      trigger: "recording_matched",
      inputKey: `${meetingId}:${recordingId}`,
      model: "typesafe/jev-1.13",
      status: "answered",
      attempts: 1,
      verdict: "disagrees",
      reviewState: "open",
      createdAt: NOW,
    } as never),
  );

const lines = (...speakers: [string, number, string][]) =>
  speakers.map(([speaker, second, text]) => ({
    speaker,
    timestamp: `00:${String(Math.floor(second / 60)).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}`,
    text,
  }));
/** Stores a transcript on a recording. */
const transcript = (f: Fixture, id: Id<"callRecordings">, rows: ReturnType<typeof lines>) =>
  f.t.run(async (ctx) => {
    const storageId = await ctx.storage.store(new Blob([JSON.stringify(rows)], { type: "application/json" }));
    await ctx.db.patch("callRecordings", id, { transcriptStorageId: storageId, transcriptLineCount: rows.length });
  });
const leadOf = (f: Fixture, meetingId: Id<"meetings">) =>
  f.t.run(async (ctx) => {
    const m = await ctx.db.get("meetings", meetingId);
    return (await ctx.db.get("opportunities", m!.opportunityId))!.leadId;
  });
const page = { numItems: 50, cursor: null };
const attach = (as: As, args: FunctionArgs<typeof api.fathom.recordings.attach>) =>
  as.mutation(api.fathom.recordings.attach, args).then(() => "ok", getErrorCode);
const WORDS = "and that is how the program works for people like you every single week";

describe("the desk's queue", () => {
  it("shows a recording of several calls whose transcript is gone, and never who spoke", async () => {
    const f = await fixture();
    // Several calls, still checked by nobody, and no transcript left.
    const gone = await recording(f, { scope: "shared" });
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: gone, meetingId: f.danaId });
    await f.t.run((ctx) => ctx.db.patch("callRecordings", gone, { transcriptExpiresAt: NOW - 1 }));
    // One with a transcript that names a guest.
    const named = await recording(f);
    await transcript(f, named, lines(["closer@example.com", 1, WORDS], ["Zelda Quartz", 20, WORDS]));

    const split = await f.closer.query(api.fathom.desk.list, { lane: "split", paginationOpts: page });
    expect(split.page.map((r) => [r.recordingId, r.group, r.calls])).toEqual([[gone, "find_meeting", ["Dana Whitfield"]]]);
    const unmatched = await f.admin.query(api.fathom.desk.list, { lane: "unmatched", paginationOpts: page });
    expect(unmatched.page.map((r) => r.recordingId)).toEqual([named]);
    expect(JSON.stringify([split, unmatched])).not.toContain("Zelda");

    // Who spoke is read on demand, for this viewer only.
    expect(await f.closer.action(api.fathom.desk.labels, { recordingIds: [named, gone] })).toEqual([
      { recordingId: named, transcript: true, guests: ["Zelda Quartz"], more: 0 },
      { recordingId: gone, transcript: false, guests: [], more: 0 },
    ]);
    expect(await f.other.action(api.fathom.desk.labels, { recordingIds: [named] })).toEqual([]);
    expect(await f.far.action(api.fathom.desk.labels, { recordingIds: [named] })).toEqual([]);
  });

  it("offers a link Magnus made alone for taking back", async () => {
    const f = await fixture();
    const id = await recording(f, {
      meetingId: f.danaId,
      matchStatus: "matched",
      matchMethod: "time_only",
      matchedAt: NOW,
      scope: "single",
      partsRevision: 2,
      reviewState: "needs_review",
    });
    const [item] = (await f.admin.query(api.fathom.desk.list, { lane: "split", paginationOpts: page })).page;
    expect(item).toMatchObject({ recordingId: id, group: "check_link", withdraw: { meeting: "Dana Whitfield", expectedRevision: 2 } });
    expect((await f.other.query(api.fathom.desk.list, { lane: "split", paginationOpts: page })).page).toEqual([]);
  });

  it("keeps each closer to their own recordings, and each tenant to its own", async () => {
    const f = await fixture();
    const id = await recording(f);
    expect((await f.other.query(api.fathom.desk.list, { lane: "unmatched", paginationOpts: page })).page).toEqual([]);
    expect((await f.far.query(api.fathom.desk.list, { lane: "unmatched", paginationOpts: page })).page).toEqual([]);
    expect(await attach(f.other, { recordingId: id, meetingId: f.danaId })).toBe("fathom.recording_forbidden");
    expect(await attach(f.other, { recordingId: id, notASalesCall: true })).toBe("fathom.recording_forbidden");
    expect(await attach(f.far, { recordingId: id, notASalesCall: true })).toBe("fathom.recording_forbidden");
    expect(await f.other.action(api.fathom.desk.evidence, { recordingId: id }).then(() => "ok", getErrorCode)).toBe(
      "fathom.recording_forbidden",
    );
    expect(await f.far.action(api.fathom.desk.evidence, { recordingId: id }).then(() => "ok", getErrorCode)).toBe(
      "fathom.recording_forbidden",
    );
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: id, notASalesCall: true, expectedRevision: 0 });
    for (const as of [f.other, f.far])
      expect(
        await as.mutation(api.fathom.desk.reopen, { recordingId: id, expectedRevision: 1 }).then(() => "ok", getErrorCode),
      ).toBe("fathom.recording_forbidden");
    expect(await row(f, id)).toMatchObject({ matchStatus: "ignored" });
  });
});

describe("confirming the one booking at that time", () => {
  it("lays the caller beside the booking, with its person, and places nothing on its own", async () => {
    const f = await fixture();
    const id = await recording(f);
    await transcript(f, id, lines(["closer@example.com", 1, WORDS], ["iPhone", 30, WORDS]));
    const evidence = await f.closer.action(api.fathom.desk.evidence, { recordingId: id });
    expect(evidence.confirm).toMatchObject({
      meetingId: f.danaId,
      leadId: await leadOf(f, f.danaId),
      status: "held",
      caller: { name: "iPhone" },
      guests: 1,
      // With the overlap rule off, Rui's booking while it ran means someone else may be on it.
      conflicts: ["several"],
      secondGuest: false,
    });
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched" });

    // With it on, a booking whose person is never heard doesn't count.
    await f.t.run((ctx) => ctx.db.patch("tenants", f.tenantId, { fathomRules: { overlap: true, changedAt: NOW } }));
    const on = await f.closer.action(api.fathom.desk.evidence, { recordingId: id });
    expect(on.confirm).toMatchObject({ meetingId: f.danaId, conflicts: [], secondGuest: false });

    // A second guest nothing ties to Dana's booking: the card asks "One call with several people?".
    await transcript(f, id, lines(["closer@example.com", 1, WORDS], ["iPhone", 30, WORDS], ["Galaxy Tab", 600, "hi"]));
    const second = await f.closer.action(api.fathom.desk.evidence, { recordingId: id });
    expect(second.confirm).toMatchObject({ conflicts: ["several"], secondGuest: true, guests: 2 });
  });

  it("refuses a stale card", async () => {
    const f = await fixture();
    const id = await recording(f);
    expect(
      await attach(f.closer, { recordingId: id, meetingId: f.danaId, expectedRevision: 4, expectedMeeting: { status: "held" } }),
    ).toBe("fathom.split_stale");
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched" });
  });

  it("refuses a booking Calendly canceled after the person looked", async () => {
    const f = await fixture();
    const id = await recording(f);
    const leadId = await leadOf(f, f.danaId);
    await f.t.run((ctx) => ctx.db.patch("meetings", f.danaId, { status: "canceled" }));
    expect(
      await attach(f.closer, { recordingId: id, meetingId: f.danaId, expectedRevision: 0, expectedMeeting: { status: "held", leadId } }),
    ).toBe("fathom.meeting_changed");
    const r = await row(f, id);
    expect([r.matchStatus, r.meetingId, r.partsRevision]).toEqual(["unmatched", undefined, undefined]);
  });

  it("refuses a meeting a merge gave to someone else, and confirms one that is as shown", async () => {
    const f = await fixture();
    const id = await recording(f);
    const leadId = await leadOf(f, f.danaId);
    const other = await leadOf(f, f.ruiId);
    await f.t.run(async (ctx) => {
      const m = await ctx.db.get("meetings", f.danaId);
      await ctx.db.patch("opportunities", m!.opportunityId, { leadId: other });
    });
    expect(
      await attach(f.admin, { recordingId: id, meetingId: f.danaId, expectedRevision: 0, expectedMeeting: { status: "held", leadId } }),
    ).toBe("fathom.meeting_changed");
    expect(
      await attach(f.admin, {
        recordingId: id,
        meetingId: f.danaId,
        expectedRevision: 0,
        expectedMeeting: { status: "held", leadId: other },
      }),
    ).toBe("ok");
    expect(await row(f, id)).toMatchObject({ matchStatus: "matched", meetingId: f.danaId, matchMethod: "manual", humanDecided: true });
  });
});

describe("not a sales call on a recording of several calls", () => {
  it("takes its calls off, withdraws their readings, marks it, and comes back on undo", async () => {
    const f = await fixture();
    const id = await recording(f, { scope: "shared", autoRule: "overlap" });
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: id, meetingId: f.danaId });
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: id, meetingId: f.ruiId });
    const parts = await f.t.run((ctx) => partsOf(ctx, id));
    expect(parts).toHaveLength(2);
    const opinionId = await opinion(f, f.danaId, parts.find((p) => p.meetingId === f.danaId)!._id);
    const revision = (await row(f, id)).partsRevision ?? 0;

    // The card's revision is checked first.
    expect(await attach(f.closer, { recordingId: id, notASalesCall: true, expectedRevision: revision - 1 })).toBe(
      "fathom.split_stale",
    );
    expect(await attach(f.closer, { recordingId: id, notASalesCall: true, expectedRevision: revision })).toBe("ok");

    const source = await row(f, id);
    expect(source).toMatchObject({ matchStatus: "ignored", humanDecided: true, partsRevision: revision + 1 });
    expect(source.autoRule).toBeUndefined();
    expect(source.decidedFrom?.partMeetingIds?.sort()).toEqual([f.danaId, f.ruiId].sort());
    for (const part of parts) {
      const retired = await row(f, part._id);
      // A retired part keeps its source; that is what tells it from a dismissed recording.
      expect(retired).toMatchObject({ matchStatus: "ignored", sourceRecordingId: id });
      expect(retired.meetingId).toBeUndefined();
    }
    expect(await f.t.run((ctx) => ctx.db.get("secondOpinions", opinionId))).toMatchObject({ status: "skipped" });
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toBeNull();

    await f.closer.mutation(api.fathom.desk.reopen, { recordingId: id, expectedRevision: revision + 1 });
    const back = await row(f, id);
    expect(back).toMatchObject({ matchStatus: "matched", scope: "shared", humanDecided: true, reviewState: "needs_review" });
    expect(back.decidedFrom).toBeUndefined();
    const again = await f.t.run((ctx) => partsOf(ctx, id));
    expect(again.map((p) => p.meetingId).sort()).toEqual([f.danaId, f.ruiId].sort());
    expect(again.every((p) => p.slice === undefined && !parts.some((old) => old._id === p._id))).toBe(true);
  });
});

describe("recordings the list set aside", () => {
  it("lists them newest first, the closer's own, without retired parts", async () => {
    const f = await fixture();
    const older = await recording(f, { matchStatus: "ignored", autoRule: "list", partsRevision: 1, createdAt: NOW - 2 * 60 * MIN });
    const newer = await recording(f, { matchStatus: "ignored", autoRule: "list", partsRevision: 3, createdAt: NOW - 60 * MIN });
    // Not set aside by the list, or not the closer's.
    await recording(f, { matchStatus: "ignored", matchMethod: "manual" });
    await f.t.run(async (ctx) => {
      const id = await insertRecording(ctx, { tenantId: f.tenantId, userId: f.otherId, fathomRecordingId: 999, at: START });
      await ctx.db.patch("callRecordings", id, { matchStatus: "ignored", autoRule: "list" });
    });
    const mine = await f.closer.query(api.fathom.desk.setAside, {});
    expect(mine.rows.map((r) => [r.recordingId, r.expectedRevision])).toEqual([
      [newer, 3],
      [older, 1],
    ]);
    expect((await f.admin.query(api.fathom.desk.setAside, {})).rows).toHaveLength(3);
    expect((await f.far.query(api.fathom.desk.setAside, {})).rows).toEqual([]);
    expect(mine.viewerKey).toBe(`${f.tenantId}:${f.closerId}`);

    await f.closer.mutation(api.fathom.withdraw.withdraw, { recordingId: newer, expectedRevision: 3 });
    expect((await f.closer.query(api.fathom.desk.setAside, {})).rows.map((r) => r.recordingId)).toEqual([older]);
  });
});
