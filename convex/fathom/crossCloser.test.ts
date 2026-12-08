import rateLimiter from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getErrorCode } from "../../lib/errors";
import { qualifiedLifecycle, registerComponents } from "../../tests/bookingHarness";
import { insertRecording } from "../../tests/fathomRuleFixtures";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { initialSettings } from "../callInsights/settings";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { insertReceipt } from "./ingest";
import { readTranscriptPage } from "./transcript";

vi.mock("convex/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("convex/server")>()),
  getServiceToken: vi.fn(async () => "test-token"),
}));
vi.mock("../auth", () => ({ authKit: { registerRoutes: () => {} } }));

/**
 * A call one closer took on another closer's booking: an admin places it, the
 * booking and its closer stay, and the recorder, the booked closer and admins
 * read it. Nothing here moves across closers on its own.
 */
const MIN = 60_000;
const NOW = Date.parse("2026-11-03T18:00:00Z");
const START = NOW - 2 * 60 * MIN;
const DANA = "DANA-ONLY my revenue is nine thousand a month";
const RUI = "RUI-ONLY I owe forty thousand on the studio";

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

const stamp = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(Math.floor(min % 60)).padStart(2, "0")}:00`;
const closerLine = (min: number) => ({
  speaker: { display_name: "Casey Closer", matched_calendar_invitee_email: "closer@example.com" },
  timestamp: stamp(min),
  text: "Tell me more about how the business is going this year so far.",
});
const talk = (name: string, from: number, to: number, phrase: string) =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    i % 2 === 0
      ? { speaker: { display_name: name }, timestamp: stamp(from + i), text: `${phrase}, and that is where we are today.` }
      : closerLine(from + i),
  );
/** Dana 1-29 on the recorder's own booking, Rui 45-79. */
const transcript = [closerLine(0), ...talk("Dana Whitfield", 1, 29, DANA), closerLine(44), ...talk("Rui Almeida", 45, 79, RUI)];

async function fixture(ruiCloser: "recorder" | "other") {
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
      fullName: string,
    ) => ctx.db.insert("users", { tenantId, email, workosUserId, role, isActive: true, fullName });
    const closerId = await user(tenantId, "closer@example.com", "user_closer", "closer", "Casey Closer");
    const otherId = await user(tenantId, "other@example.com", "user_other", "closer", "Olly Other");
    await user(tenantId, "third@example.com", "user_third", "closer", "Theo Third");
    const adminId = await user(tenantId, "admin@example.com", "user_admin", "tenant_admin", "Ada Admin");
    await user(elsewhereId, "far@example.com", "user_far", "tenant_admin", "Far Away");
    await ctx.db.patch("tenants", tenantId, { callInsights: { ...initialSettings(adminId, NOW), mode: "on" } });
    const connectionId = await ctx.db.insert("fathomCloserConnections", {
      tenantId,
      userId: closerId,
      revision: 1,
      status: "active",
      connectedAt: NOW,
    });
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId,
      connectionId,
      userId: closerId,
      grantKey: "test-grant",
      state: "active",
      tokenVersion: 1,
      liveWatermark: NOW,
      historyEpoch: 0,
    });
    await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
    return { tenantId, closerId, otherId, adminId, grantId };
  });
  const f = {
    t,
    ...ids,
    closer: t.withIdentity({ subject: "user_closer", org_id: "org_test" }),
    other: t.withIdentity({ subject: "user_other", org_id: "org_test" }),
    third: t.withIdentity({ subject: "user_third", org_id: "org_test" }),
    admin: t.withIdentity({ subject: "user_admin", org_id: "org_test" }),
    far: t.withIdentity({ subject: "user_far", org_id: "org_elsewhere" }),
  };
  return {
    ...f,
    danaId: await meeting(f, "Dana Whitfield", START, f.closerId),
    ruiId: await meeting(f, "Rui Almeida", START + 45 * MIN, ruiCloser === "other" ? f.otherId : f.closerId),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type As = Fixture["closer"];

async function meeting(
  f: { t: ReturnType<typeof convexTest>; tenantId: Id<"tenants"> },
  name: string,
  at: number,
  closerId: Id<"users">,
) {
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
      assignedCloserId: closerId,
      stage: "booked",
      outcome: "open",
      createdAt: NOW,
      updatedAt: NOW,
    });
    return ctx.db.insert("meetings", {
      tenantId: f.tenantId,
      opportunityId,
      assignedCloserId: closerId,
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

/** A one-person recording of the recorder's, nobody's meeting yet, with a transcript. */
const singleRecording = (f: Fixture, inviteeEmails: string[] = []) =>
  f.t.run(async (ctx) => {
    const id = await insertRecording(ctx, { tenantId: f.tenantId, userId: f.closerId, fathomRecordingId: 501, at: START + 45 * MIN });
    const lines = talk("Rui Almeida", 0, 20, RUI).map((l) => ({ speaker: l.speaker.display_name, timestamp: l.timestamp, text: l.text }));
    const transcriptStorageId = await ctx.storage.store(new Blob([JSON.stringify(lines)], { type: "application/json" }));
    await ctx.db.patch("callRecordings", id, {
      transcriptStorageId,
      transcriptLineCount: lines.length,
      transcriptExpiresAt: NOW + 30 * 86_400_000,
      summaryMarkdown: "Rui owes on the studio.",
      inviteeEmails,
    });
    return id;
  });

async function ingestShared(f: Fixture) {
  const data = {
    recording_id: 77,
    title: "Impromptu Zoom Meeting",
    meeting_title: "Impromptu Zoom Meeting",
    url: "https://fathom.video/calls/77",
    share_url: "https://fathom.video/share/77",
    recorded_by: { email: "closer@example.com", name: "Casey Closer" },
    recording_start_time: new Date(START).toISOString(),
    recording_end_time: new Date(START + 90 * MIN).toISOString(),
    calendar_invitees_domains_type: "one_or_more_external",
    calendar_invitees: [{ email: "closer@example.com", is_external: false }],
    transcript,
    default_summary: { markdown_formatted: "SUMMARY-ONLY notes on both prospects" },
    action_items: [],
  };
  const eventId = await f.t.run(async (ctx) => {
    const payloadStorageId = await ctx.storage.store(new Blob([JSON.stringify(data)], { type: "application/json" }));
    const grant = (await ctx.db.get("fathomGrants", f.grantId))!;
    const webhookMessageId = `sync:${f.grantId}:one`;
    await insertReceipt(ctx, { grant, webhookMessageId, payloadStorageId });
    return (await ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_tenantId_and_webhookMessageId", (q) =>
        q.eq("tenantId", f.tenantId).eq("webhookMessageId", webhookMessageId),
      )
      .unique())!._id;
  });
  await f.t.action(internal.fathom.ingest.process, { eventId });
  const all = await f.t.run((ctx) => ctx.db.query("callRecordings").take(50));
  return all.find((r) => !r.sourceRecordingId)!;
}

const code = <T>(p: Promise<T>) => p.then(() => "ok", getErrorCode);
const read = (as: As, meetingId: Id<"meetings">) => as.query(api.fathom.recordings.forMeeting, { meetingId });
const insights = (as: As, meetingId: Id<"meetings">) => as.query(api.callInsights.queries.forMeeting, { meetingId });
const partOn = (f: Fixture, meetingId: Id<"meetings">) =>
  f.t.run(async (ctx) =>
    (await ctx.db.query("callRecordings").withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId)).take(10)).find(
      (r) => r.matchStatus === "matched",
    ),
  );
/** What the booking, its closer and its credit are. */
const booking = (f: Fixture, meetingId: Id<"meetings">) =>
  f.t.run(async (ctx) => {
    const m = (await ctx.db.get("meetings", meetingId))!;
    const deal = (await ctx.db.get("opportunities", m.opportunityId))!;
    return {
      meetingCloser: m.assignedCloserId,
      dealCloser: deal.assignedCloserId,
      leadId: deal.leadId,
      credit: await ctx.db
        .query("dealAttributions")
        .withIndex("by_tenantId_and_meetingId", (q) => q.eq("tenantId", f.tenantId).eq("meetingId", meetingId))
        .take(20),
      dealCredit: await ctx.db
        .query("dealAttributions")
        .withIndex("by_tenantId_and_opportunityId_and_role", (q) =>
          q.eq("tenantId", f.tenantId).eq("opportunityId", deal._id),
        )
        .take(20),
    };
  });
/** A merge gives the meeting's deal to another person. */
const mergeAway = (f: Fixture, meetingId: Id<"meetings">) =>
  f.t.run(async (ctx) => {
    const m = (await ctx.db.get("meetings", meetingId))!;
    const leadId = await ctx.db.insert("leads", {
      tenantId: f.tenantId,
      status: "active",
      fullName: "Someone Else",
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...qualifiedLifecycle(NOW),
    });
    await ctx.db.patch("opportunities", m.opportunityId, { leadId });
  });

describe("a call one closer took on another closer's booking", () => {
  it("lets only an admin place it, and leaves the booking, its closer and its credit as they were", async () => {
    const f = await fixture("other");
    await f.t.run(async (ctx) => {
      const deal = (await ctx.db.get("opportunities", (await ctx.db.get("meetings", f.ruiId))!.opportunityId))!;
      await ctx.db.patch("leads", deal.leadId, { email: "rui@example.com" });
    });
    const recordingId = await singleRecording(f, ["closer@example.com", "rui@example.com"]);

    // The recorder's own pickers show their own bookings only, whatever they ask for.
    const own = await f.closer.query(api.fathom.recordings.assignmentMeetings, {
      recordedAt: START + 45 * MIN,
      userId: f.otherId,
    });
    expect(own.meetings.map((m) => m.meetingId)).toEqual([f.danaId]);
    expect(await code(f.closer.action(api.fathom.recordings.bookingsAcrossClosers, { recordingId }))).toBe(
      "auth.insufficient_permissions",
    );
    expect(await code(f.closer.mutation(api.fathom.recordings.attach, { recordingId, meetingId: f.ruiId }))).toBe(
      "fathom.meeting_forbidden",
    );
    expect(await code(f.far.action(api.fathom.recordings.bookingsAcrossClosers, { recordingId }))).toBe(
      "fathom.recording_forbidden",
    );

    // An admin searches every closer's bookings: the one whose person's email was on the call first.
    const across = await f.admin.action(api.fathom.recordings.bookingsAcrossClosers, { recordingId });
    expect(across.meetings[0]).toMatchObject({
      meetingId: f.ruiId,
      closerUserId: f.otherId,
      closerName: "Olly Other",
      emailMatch: true,
    });
    expect(across.meetings.find((m) => m.meetingId === f.danaId)).toMatchObject({ closerName: "Casey Closer", emailMatch: false });
    expect(JSON.stringify(across)).not.toContain("@example.com");

    const before = await booking(f, f.ruiId);
    await f.admin.mutation(api.fathom.recordings.attach, { recordingId, meetingId: f.ruiId });
    expect(await partOn(f, f.ruiId)).toMatchObject({ _id: recordingId, recordedByUserId: f.closerId, matchMethod: "manual" });
    expect(await booking(f, f.ruiId)).toEqual(before);
    expect(before.meetingCloser).toBe(f.otherId);
  });

  it("is read by the recorder, the booked closer and admins, and by nobody else", async () => {
    const f = await fixture("other");
    const recordingId = await singleRecording(f);
    await f.admin.mutation(api.fathom.recordings.attach, { recordingId, meetingId: f.ruiId });

    for (const as of [f.closer, f.other, f.admin])
      expect(await read(as, f.ruiId)).toMatchObject({
        recordingId,
        summary: "Rui owes on the studio.",
        transcriptPageCount: 1,
        // The card says who took the call.
        recordedByName: "Casey Closer",
      });
    expect(await code(read(f.third, f.ruiId))).toBe("fathom.meeting_forbidden");
    expect(await code(read(f.far, f.ruiId))).toBe("fathom.meeting_forbidden");

    // Call insights: the same three, and nobody else.
    for (const as of [f.closer, f.other, f.admin]) expect(await insights(as, f.ruiId)).not.toBeNull();
    expect(await insights(f.third, f.ruiId)).toBeNull();
    await f.t.run(async (ctx) => {
      const far = (await ctx.db.query("tenants").withIndex("by_workosOrgId", (q) => q.eq("workosOrgId", "org_elsewhere")).unique())!;
      await ctx.db.patch("tenants", far._id, { callInsights: { ...initialSettings(f.adminId, NOW), mode: "on" } });
    });
    expect(await insights(f.far, f.ruiId)).toBeNull();

    // A call on the recorder's own booking says nothing about who recorded it.
    const ownId = await f.t.run(async (ctx) => {
      const id = await insertRecording(ctx, { tenantId: f.tenantId, userId: f.closerId, fathomRecordingId: 502, at: START });
      await ctx.db.patch("callRecordings", id, { meetingId: f.danaId, matchStatus: "matched", matchMethod: "manual" });
      return id;
    });
    const view = await read(f.closer, f.danaId);
    expect(view?.recordingId).toBe(ownId);
    expect(view?.recordedByName).toBeUndefined();

    // The booked closer still can't change the recorder's recording.
    expect(await code(f.other.mutation(api.fathom.recordings.attach, { recordingId, notASalesCall: true }))).toBe(
      "fathom.recording_forbidden",
    );
  });

  it("can be split onto the other closer's booking by an admin, not by the recorder", async () => {
    const f = await fixture("other");
    const source = await ingestShared(f);
    const detail = await f.admin.action(api.fathom.review.detail, { recordingId: source._id });
    const danaCall = detail.calls.find((c) => c.meetingId === f.danaId);
    const calls = [
      { meetingId: f.danaId, startMs: danaCall?.startMs ?? 1 * MIN, endMs: danaCall?.endMs ?? 29 * MIN },
      { meetingId: f.ruiId, startMs: 45 * MIN, endMs: 79 * MIN },
    ];
    expect(
      await code(
        f.closer.action(api.fathom.review.saveSplit, { recordingId: source._id, expectedRevision: detail.partsRevision, calls }),
      ),
    ).toBe("fathom.meeting_forbidden");

    const before = await booking(f, f.ruiId);
    await f.admin.action(api.fathom.review.saveSplit, { recordingId: source._id, expectedRevision: detail.partsRevision, calls });
    const rui = (await partOn(f, f.ruiId))!;
    expect(rui).toMatchObject({ sourceRecordingId: source._id, recordedByUserId: f.closerId, slice: { verifiedBy: "manual" } });
    const lines = (await f.t.run((ctx) => readTranscriptPage(ctx, rui._id, 1, 200))).lines.map((l) => l.text).join("\n");
    expect(lines).toContain("RUI-ONLY");
    expect(lines).not.toContain("DANA-ONLY");
    expect(await booking(f, f.ruiId)).toEqual(before);

    for (const as of [f.closer, f.other, f.admin])
      expect(await read(as, f.ruiId)).toMatchObject({ part: "ready", recordedByName: "Casey Closer" });
    expect(await code(read(f.third, f.ruiId))).toBe("fathom.meeting_forbidden");
    // Only the recorder and admins open the whole recording: it holds Dana's call too.
    expect(await code(f.other.action(api.fathom.review.detail, { recordingId: source._id }))).toBe(
      "fathom.recording_forbidden",
    );
    // The recorder can't take the admin's placement off: by saving the split
    // without it, by setting the recording aside, or by dismissing that call.
    // Adding a call is refused as well, since they couldn't save its times after.
    const placed = await f.admin.action(api.fathom.review.detail, { recordingId: source._id });
    for (const attempt of [
      () => f.closer.action(api.fathom.review.saveSplit, {
        recordingId: source._id,
        expectedRevision: placed.partsRevision,
        calls: [calls[0]],
      }),
      () => f.closer.mutation(api.fathom.recordings.attach, {
        recordingId: source._id,
        notASalesCall: true,
        expectedRevision: placed.partsRevision,
      }),
      () => f.closer.mutation(api.fathom.recordings.attach, { recordingId: rui._id, notASalesCall: true }),
      () => f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, meetingId: f.danaId }),
    ])
      expect(await code(attempt())).toBe("fathom.recording_forbidden");
    expect(await partOn(f, f.ruiId)).toMatchObject({ _id: rui._id, matchStatus: "matched" });
    // The call on the other closer's booking is told apart by its person, as the recorder's own are.
    const again = await f.admin.action(api.fathom.review.detail, { recordingId: source._id });
    expect(again.calls.map((c) => [c.meetingId, c.proposedBy])).toEqual([
      [f.danaId, "saved"],
      [f.ruiId, "saved"],
    ]);
  });
});

describe("a merge while the split dialog is open", () => {
  async function openThenMerge(f: Fixture, as: As, merged: Id<"meetings">, calls: (d: { meetingId: Id<"meetings">; startMs?: number; endMs?: number }[]) => { meetingId: Id<"meetings">; startMs: number; endMs: number }[]) {
    const source = (await f.t.run((ctx) => ctx.db.query("callRecordings").take(50))).find((r) => !r.sourceRecordingId)!;
    const detail = await as.action(api.fathom.review.detail, { recordingId: source._id });
    await mergeAway(f, merged);
    return code(
      as.action(api.fathom.review.saveSplit, {
        recordingId: source._id,
        expectedRevision: detail.partsRevision,
        reviewToken: detail.reviewToken,
        calls: calls(detail.calls),
      }),
    );
  }
  const asShown = (d: { meetingId: Id<"meetings">; startMs?: number; endMs?: number }[]) =>
    d.map((c) => ({ meetingId: c.meetingId, startMs: c.startMs!, endMs: c.endMs! }));

  it("is refused on the recorder's own booking", async () => {
    const f = await fixture("recorder");
    await ingestShared(f);
    expect(await openThenMerge(f, f.closer, f.ruiId, asShown)).toBe("fathom.split_stale");
    expect((await partOn(f, f.ruiId))?.slice).toBeUndefined();
    // Opened again, it shows the person the meeting is with now, and saves.
    const source = (await f.t.run((ctx) => ctx.db.query("callRecordings").take(50))).find((r) => !r.sourceRecordingId)!;
    const detail = await f.closer.action(api.fathom.review.detail, { recordingId: source._id });
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: source._id,
      expectedRevision: detail.partsRevision,
      reviewToken: detail.reviewToken,
      calls: asShown(detail.calls),
    });
    expect((await partOn(f, f.ruiId))?.slice).toMatchObject({ verifiedBy: "manual" });
  });

  it("is refused the same way on another closer's booking", async () => {
    const f = await fixture("other");
    const source = await ingestShared(f);
    const first = await f.admin.action(api.fathom.review.detail, { recordingId: source._id });
    const danaCall = first.calls.find((c) => c.meetingId === f.danaId);
    await f.admin.action(api.fathom.review.saveSplit, {
      recordingId: source._id,
      expectedRevision: first.partsRevision,
      calls: [
        { meetingId: f.danaId, startMs: danaCall?.startMs ?? 1 * MIN, endMs: danaCall?.endMs ?? 29 * MIN },
        { meetingId: f.ruiId, startMs: 45 * MIN, endMs: 79 * MIN },
      ],
    });
    const saved = (await partOn(f, f.ruiId))!;
    // The admin opens it again to move Rui's end, and Rui's deal goes to someone else meanwhile.
    expect(
      await openThenMerge(f, f.admin, f.ruiId, (d) =>
        asShown(d).map((c) => (c.meetingId === f.ruiId ? { ...c, endMs: 70 * MIN } : c)),
      ),
    ).toBe("fathom.split_stale");
    expect((await partOn(f, f.ruiId))?._id).toBe(saved._id);
  });

  it("is refused when it lands after the dialog's check, before the save", async () => {
    const f = await fixture("other");
    const source = await ingestShared(f);
    const { leadId } = await booking(f, f.ruiId);
    await mergeAway(f, f.ruiId);
    const outcome = await f.t.run(async (ctx) => {
      const storageId = await ctx.storage.store(new Blob(["[]"], { type: "application/json" }));
      return { storageId, revision: (await ctx.db.get("callRecordings", source._id))!.partsRevision ?? 0 };
    });
    expect(
      await f.admin.mutation(internal.fathom.review.applySplit, {
        recordingId: source._id,
        expectedRevision: outcome.revision,
        parts: [
          { meetingId: f.ruiId, leadId, startLine: 31, endLineExclusive: 66, startMs: 45 * MIN, endMs: 80 * MIN, storageId: outcome.storageId, lineCount: 35 },
        ],
      }),
    ).toBe("stale");
  });
});
