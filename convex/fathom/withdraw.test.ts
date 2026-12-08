import rateLimiter from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getErrorCode } from "../../lib/errors";
import { qualifiedLifecycle, registerComponents } from "../../tests/bookingHarness";
import { insertRecording } from "../../tests/fathomRuleFixtures";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { applyEvidence, partsOf, replaceParts } from "./parts";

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
const withdraw = (as: As, recordingId: Id<"callRecordings">, expectedRevision: number) =>
  as.mutation(api.fathom.withdraw.withdraw, { recordingId, expectedRevision }).then(() => "ok", getErrorCode);
/** Matched to Dana by Magnus alone, as one call. */
const automaticLink = (f: Fixture) =>
  recording(f, {
    meetingId: f.danaId,
    matchStatus: "matched",
    matchMethod: "speaker_name",
    matchedAt: NOW,
    scope: "single",
    partsRevision: 1,
    autoRule: "time_name",
  });

describe("a person's decision about a recording", () => {
  it("survives an undo: the matcher leaves a dismissed and reopened recording alone", async () => {
    const f = await fixture();
    const id = await recording(f);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: id, notASalesCall: true, expectedRevision: 0 });
    await f.closer.mutation(api.fathom.desk.reopen, { recordingId: id, expectedRevision: 1 });
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched", humanDecided: true });
    expect(await row(f, id).then((r) => [r.matchedByUserId, r.decidedFrom, r.matchMethod])).toEqual([
      undefined, undefined, undefined,
    ]);
    const outcome = await f.t.run((ctx) =>
      applyEvidence(ctx, id, { links: [{ meetingId: f.danaId, method: "speaker_name" }], suggestions: [], whole: true }, NOW),
    );
    expect(outcome).toBe("untouched");
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched", partsRevision: 2 });
  });

  it("marks the recording and clears the rule on every write a person makes", async () => {
    const f = await fixture();
    const auto = { autoRule: "time_name" as const };
    const check = async (id: Id<"callRecordings">) => {
      const r = await row(f, id);
      expect(r.humanDecided).toBe(true);
      expect(r.autoRule).toBeUndefined();
    };

    const whole = await recording(f, auto);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: whole, meetingId: f.danaId });
    await check(whole);

    const dismissed = await recording(f, auto);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: dismissed, notASalesCall: true });
    await check(dismissed);

    const reopened = await recording(f);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: reopened, meetingId: f.ruiId, expectedRevision: 0 });
    await f.t.run((ctx) => ctx.db.patch("callRecordings", reopened, { ...auto, humanDecided: undefined }));
    await f.closer.mutation(api.fathom.desk.reopen, { recordingId: reopened, expectedRevision: 1 });
    await check(reopened);

    // A meeting added to a recording of several calls, then one of its calls taken off by hand.
    const shared = await recording(f, { ...auto, scope: "shared" });
    const third = await meeting(f, "Sam Third", START + 60 * MIN);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: shared, meetingId: third });
    await check(shared);
    await f.t.run((ctx) => ctx.db.patch("callRecordings", shared, { ...auto, humanDecided: undefined }));
    const [part] = await f.t.run((ctx) => partsOf(ctx, shared));
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: part._id, notASalesCall: true });
    await check(shared);

    // A split a person saves, here with no calls left.
    const split = await recording(f, { ...auto, scope: "shared", matchStatus: "matched", partsRevision: 3 });
    expect(
      await f.t.run((ctx) => replaceParts(ctx, { sourceId: split, expectedRevision: 3, userId: f.closerId, parts: [] }, NOW)),
    ).toBe("saved");
    await check(split);
  });

  it("keeps a meeting added by hand to an unmatched recording of several calls in the split lane", async () => {
    const f = await fixture();
    const id = await recording(f, { scope: "shared" });
    await f.t.run(async (ctx) => {
      const storageId = await ctx.storage.store(new Blob(["[]"], { type: "application/json" }));
      await ctx.db.patch("callRecordings", id, { transcriptStorageId: storageId, transcriptLineCount: 0 });
    });
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: id, meetingId: f.danaId });
    expect(await row(f, id)).toMatchObject({ humanDecided: true, matchStatus: "matched", reviewState: "needs_review" });
    const lane = await f.closer.query(api.fathom.desk.list, { lane: "split", paginationOpts: { numItems: 10, cursor: null } });
    expect(lane.page.map((r) => r.recordingId)).toEqual([id]);
  });
});

describe("taking back a decision Magnus made alone", () => {
  for (const who of ["closer", "admin"] as const)
    it(`takes an automatic link off its meeting for the ${who === "closer" ? "recorder" : "admin"}`, async () => {
      const f = await fixture();
      const id = await automaticLink(f);
      const opinionId = await opinion(f, f.danaId, id);
      expect(await f[who].query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toMatchObject({
        withdraw: { expectedRevision: 1 },
      });
      expect(await withdraw(f[who], id, 1)).toBe("ok");
      const r = await row(f, id);
      expect(r).toMatchObject({
        matchStatus: "unmatched",
        partsRevision: 2,
        humanDecided: true,
        rejectedMeetingIds: [f.danaId],
      });
      expect([r.meetingId, r.matchMethod, r.autoRule]).toEqual([undefined, undefined, undefined]);
      expect(await f.t.run((ctx) => ctx.db.get("secondOpinions", opinionId))).toMatchObject({ status: "skipped" });
      expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toBeNull();
      // The matcher doesn't put it back.
      expect(
        await f.t.run((ctx) =>
          applyEvidence(ctx, id, { links: [{ meetingId: f.danaId, method: "speaker_name" }], suggestions: [], whole: true }, NOW),
        ),
      ).toBe("untouched");
    });

  it("puts a promoted recording back to several calls, its meeting a waiting part", async () => {
    const f = await fixture();
    const id = await recording(f, {
      meetingId: f.danaId,
      matchStatus: "matched",
      matchMethod: "speaker_name",
      matchedAt: NOW,
      scope: "single",
      partsRevision: 4,
      autoRule: "promotion",
    });
    expect(await withdraw(f.admin, id, 4)).toBe("ok");
    const r = await row(f, id);
    expect(r).toMatchObject({
      matchStatus: "matched",
      scope: "shared",
      partsRevision: 5,
      humanDecided: true,
      reviewState: "needs_review",
    });
    expect([r.meetingId, r.autoRule, r.rejectedMeetingIds]).toEqual([undefined, undefined, undefined]);
    const parts = await f.t.run((ctx) => partsOf(ctx, id));
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ meetingId: f.danaId, matchMethod: "speaker_name", sourceRecordingId: id });
    expect(parts[0].slice).toBeUndefined();
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toMatchObject({
      part: "waiting",
    });
  });

  it("returns a recording the never-a-sales-call list set aside to the desk", async () => {
    const f = await fixture();
    const id = await recording(f, { matchStatus: "ignored", autoRule: "list", deskReason: "listed_contact", partsRevision: 1 });
    expect(await withdraw(f.closer, id, 1)).toBe("ok");
    const r = await row(f, id);
    expect(r).toMatchObject({ matchStatus: "unmatched", partsRevision: 2, humanDecided: true });
    expect([r.autoRule, r.deskReason, r.rejectedMeetingIds]).toEqual([undefined, undefined, undefined]);
  });

  it("refuses a stale card, another closer, another tenant and a person's own decision", async () => {
    const f = await fixture();
    const id = await automaticLink(f);
    expect(await withdraw(f.closer, id, 0)).toBe("fathom.decision_changed");
    expect(await withdraw(f.other, id, 1)).toBe("fathom.recording_forbidden");
    expect(await withdraw(f.far, id, 1)).toBe("fathom.recording_forbidden");
    // Neither is offered the action either.
    expect(await f.other.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId }).then(() => "ok", getErrorCode)).toBe(
      "fathom.meeting_forbidden",
    );
    expect(await row(f, id)).toMatchObject({ matchStatus: "matched", meetingId: f.danaId, partsRevision: 1 });

    const manual = await recording(f);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: manual, meetingId: f.ruiId });
    const view = await f.admin.query(api.fathom.recordings.forMeeting, { meetingId: f.ruiId });
    expect(view?.withdraw).toBeUndefined();
    const revision = (await row(f, manual)).partsRevision ?? 0;
    expect(await withdraw(f.admin, manual, revision)).toBe("fathom.person_decided");
    expect(await row(f, manual)).toMatchObject({ matchStatus: "matched", meetingId: f.ruiId, matchMethod: "manual" });
  });
});
