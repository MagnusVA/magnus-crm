import rateLimiter from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getErrorCode } from "../../lib/errors";
import { qualifiedLifecycle, registerComponents } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { initialSettings } from "../callInsights/settings";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { likeness } from "./desk";
import { insertReceipt } from "./ingest";
import { FathomRetry } from "./client";
import { applyEvidence, installConsensus, requestSplit } from "./parts";
import * as tokens from "./tokens";
import { readTranscriptPage } from "./transcript";
import { insertRecording } from "../../tests/fathomRuleFixtures";

vi.mock("convex/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("convex/server")>()),
  getServiceToken: vi.fn(async () => "test-token"),
}));
vi.mock("../auth", () => ({ authKit: { registerRoutes: () => {} } }));

const MIN = 60_000;
const NOW = Date.parse("2026-11-03T18:00:00Z");
const START = NOW - 2 * 60 * MIN;
// One phrase per person, and one in the closer's talk between the calls.
const DANA = "DANA-ONLY my revenue is nine thousand a month";
const RUI = "RUI-ONLY I owe forty thousand on the studio";
const HANDOFF = "HANDOFF-ONLY that last one is short on cash so follow up Friday";
const SUMMARY = "SUMMARY-ONLY notes on both prospects";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const stamp = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(Math.floor(min % 60)).padStart(2, "0")}:${String(Math.round((min % 1) * 60)).padStart(2, "0")}`;
const closerLine = (min: number, text = "Tell me more about how the business is going this year so far.") => ({
  speaker: { display_name: "Casey Closer", matched_calendar_invitee_email: "closer@example.com" },
  timestamp: stamp(min),
  text,
});
const guestLine = (name: string, min: number, text: string) => ({
  speaker: { display_name: name },
  timestamp: stamp(min),
  text,
});
/** A conversation: the guest and the closer take turns, a line every minute. */
const talk = (name: string, from: number, to: number, phrase: string) =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    i % 2 === 0 ? guestLine(name, from + i, `${phrase}, and that is where we are today.`) : closerLine(from + i),
  );
/** Dana 1-29, the closer alone at 31 and 44, Rui 45-79. */
const sharedTranscript = [
  closerLine(0),
  ...talk("Dana Whitfield", 1, 29, DANA),
  closerLine(31, HANDOFF),
  closerLine(44, "Okay, the next one should be joining any second now, let me check."),
  ...talk("Rui Almeida", 45, 79, RUI),
];
const singleTranscript = [closerLine(0), ...talk("Dana Whitfield", 1, 29, DANA)];

function payload(overrides: Record<string, unknown> = {}) {
  return {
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
    transcript: sharedTranscript,
    default_summary: { markdown_formatted: SUMMARY },
    action_items: [{ description: "Chase both of them" }],
    ...overrides,
  };
}

async function fixture(mode?: "manual" | "shadow" | "auto") {
  const t = convexTest({ schema, modules: convexTestModules });
  registerComponents(t);
  rateLimiter.register(t);
  const ids = await t.run(async (ctx) => {
    const tenantId = await ctx.db.insert("tenants", {
      companyName: "Test",
      contactEmail: "owner@example.com",
      workosOrgId: "org_test",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
    });
    const user = (email: string, workosUserId: string, role: "closer" | "tenant_admin", fullName: string) =>
      ctx.db.insert("users", { tenantId, email, workosUserId, role, isActive: true, fullName });
    const closerId = await user("closer@example.com", "user_closer", "closer", "Casey Closer");
    const otherId = await user("other@example.com", "user_other", "closer", "Olly Other");
    const adminId = await user("admin@example.com", "user_admin", "tenant_admin", "Ada Admin");
    await ctx.db.patch("tenants", tenantId, {
      callInsights: initialSettings(adminId, NOW),
      ...(mode ? { fathomSplit: { mode, epoch: 0, changedAt: NOW, changedByUserId: adminId } } : {}),
    });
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
    return { tenantId, closerId, otherId, adminId, connectionId, grantId };
  });
  const f = {
    t,
    ...ids,
    closer: t.withIdentity({ subject: "user_closer", org_id: "org_test" }),
    other: t.withIdentity({ subject: "user_other", org_id: "org_test" }),
    admin: t.withIdentity({ subject: "user_admin", org_id: "org_test" }),
  };
  return { ...f, danaId: await meeting(f, "Dana Whitfield", START), ruiId: await meeting(f, "Rui Almeida", START + 45 * MIN) };
}
type Base = { t: ReturnType<typeof convexTest>; tenantId: Id<"tenants">; closerId: Id<"users"> };
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function meeting(f: Base, name: string, at: number, userId?: Id<"users">) {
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
      assignedCloserId: userId ?? f.closerId,
      stage: "booked",
      outcome: "open",
      createdAt: NOW,
      updatedAt: NOW,
    });
    return ctx.db.insert("meetings", {
      tenantId: f.tenantId,
      opportunityId,
      assignedCloserId: userId ?? f.closerId,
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

async function ingest(f: Fixture, data = payload(), message = "one") {
  const eventId = await f.t.run(async (ctx) => {
    const payloadStorageId = await ctx.storage.store(new Blob([JSON.stringify(data)], { type: "application/json" }));
    const grant = (await ctx.db.get("fathomGrants", f.grantId))!;
    const webhookMessageId = `sync:${f.grantId}:${message}`;
    await insertReceipt(ctx, { grant, webhookMessageId, payloadStorageId });
    return (await ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_tenantId_and_webhookMessageId", (q) =>
        q.eq("tenantId", f.tenantId).eq("webhookMessageId", webhookMessageId),
      )
      .unique())!._id;
  });
  await f.t.action(internal.fathom.ingest.process, { eventId });
}

const rows = (f: Fixture) => f.t.run((ctx) => ctx.db.query("callRecordings").take(50));
async function state(f: Fixture) {
  const all = await rows(f);
  const source = all.find((r) => !r.sourceRecordingId)!;
  const live = all.filter((r) => r.sourceRecordingId && r.matchStatus === "matched");
  return {
    all,
    source,
    dana: live.find((r) => r.meetingId === f.danaId),
    rui: live.find((r) => r.meetingId === f.ruiId),
    retired: all.filter((r) => r.sourceRecordingId && r.matchStatus === "ignored"),
  };
}
const text = async (f: Fixture, recordingId: Id<"callRecordings">) =>
  (await f.t.run((ctx) => readTranscriptPage(ctx, recordingId, 1, 200))).lines.map((l) => l.text).join("\n");
const scheduled = async (f: Fixture, name: string) =>
  (await f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(200))).filter((job) => job.name === name);
const files = (f: Fixture) => f.t.run(async (ctx) => (await ctx.db.system.query("_storage").take(100)).length);

async function proposed(f: Fixture, as = f.closer) {
  const { source } = await state(f);
  const detail = await as.action(api.fathom.review.detail, { recordingId: source._id });
  return {
    source,
    detail,
    calls: detail.calls.map((c) => ({ meetingId: c.meetingId, startMs: c.startMs!, endMs: c.endMs! })),
  };
}

describe("a recording with two prospects", () => {
  it("holds both meetings' parts with nothing readable, and reads neither the source nor its summary", async () => {
    const f = await fixture();
    await ingest(f);
    const { source, dana, rui, all } = await state(f);
    expect(all).toHaveLength(3);
    expect(source).toMatchObject({
      matchStatus: "matched",
      scope: "shared",
      reviewState: "needs_review",
      reviewReason: "split_needed",
    });
    expect(source.meetingId).toBeUndefined();
    for (const part of [dana!, rui!]) {
      expect(part).toMatchObject({ matchMethod: "speaker_name", inviteeEmails: [] });
      expect(part.transcriptStorageId).toBeUndefined();
      expect(part.summaryMarkdown).toBeUndefined();
      expect(part.actionItems).toBeUndefined();
      expect(await text(f, part._id)).toBe("");
    }
    // The source's own lines, summary and action items are never served.
    expect(await text(f, source._id)).toBe("");
    for (const meetingId of [f.danaId, f.ruiId])
      expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId })).toMatchObject({
        part: "waiting",
        transcriptPageCount: 0,
        actionItems: [],
      });
    const view = await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId });
    expect(view?.summary).toBeUndefined();
    // No reader was queued for a call whose lines aren't verified.
    expect(await scheduled(f, "callInsights/trigger:onMatched")).toEqual([]);
    expect(await f.t.run((ctx) => ctx.db.query("secondOpinions").take(5))).toEqual([]);
    expect(await f.closer.query(api.fathom.review.queue, {})).toMatchObject({
      recordings: [{ kind: "split", calls: [{ state: "waiting" }, { state: "waiting" }] }],
    });
  });

  it("gives each meeting only its own prospect's lines once a person saves the split", async () => {
    const f = await fixture();
    await ingest(f);
    const { source, detail, calls } = await proposed(f);
    expect(detail.calls.map((c) => c.proposedBy)).toEqual(["speaker", "speaker"]);
    expect(detail.speakers.map((s) => [s.name, s.staff])).toEqual([
      ["Casey Closer", true],
      ["Dana Whitfield", false],
      ["Rui Almeida", false],
    ]);
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: source._id,
      expectedRevision: detail.partsRevision,
      calls,
    });
    const after = await state(f);
    expect(after.retired).toHaveLength(2);
    expect(after.source.reviewState).toBeUndefined();
    const danaText = await text(f, after.dana!._id);
    const ruiText = await text(f, after.rui!._id);
    expect(danaText).toContain("DANA-ONLY");
    expect(ruiText).toContain("RUI-ONLY");
    for (const [own, others] of [
      [danaText, ["RUI-ONLY", "HANDOFF-ONLY", "SUMMARY-ONLY"]],
      [ruiText, ["DANA-ONLY", "HANDOFF-ONLY", "SUMMARY-ONLY"]],
    ] as const)
      for (const phrase of others) expect(own).not.toContain(phrase);
    expect(after.dana).toMatchObject({
      matchMethod: "manual",
      matchedByUserId: f.closerId,
      slice: { verifiedBy: "manual", verifiedByUserId: f.closerId, startMs: 1 * MIN },
      recordingStartAt: START + 1 * MIN,
    });
    // Each part's clock starts at its own first line.
    const first = await f.t.run((ctx) => readTranscriptPage(ctx, after.rui!._id, 1, 1));
    expect(first.lines[0].timestamp).toBe("00:00:00");
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.ruiId })).toMatchObject({
      part: "ready",
      transcriptPageCount: 1,
    });
    // Call insights is asked once for each verified call, and for nothing else.
    expect((await scheduled(f, "callInsights/trigger:onMatched")).map((job) => job.args)).toEqual([
      [{ recordingId: after.dana!._id }],
      [{ recordingId: after.rui!._id }],
    ]);
    // The source still serves nothing whole.
    expect(await text(f, after.source._id)).toBe("");
  });

  it("refuses a stale dialog, another closer, an overlap and a meeting that isn't the recorder's", async () => {
    const f = await fixture();
    await ingest(f);
    const { source, detail, calls } = await proposed(f);
    const save = (as: typeof f.closer, over: Partial<{ expectedRevision: number; calls: typeof calls }> = {}) =>
      as
        .action(api.fathom.review.saveSplit, {
          recordingId: source._id,
          expectedRevision: detail.partsRevision,
          calls,
          ...over,
        })
        .then(
          () => "saved",
          (error) => getErrorCode(error),
        );
    expect(await save(f.closer, { expectedRevision: detail.partsRevision + 1 })).toBe("fathom.split_stale");
    expect(await save(f.other)).toBe("fathom.recording_forbidden");
    expect(await f.other.action(api.fathom.review.detail, { recordingId: source._id }).then(() => "ok", getErrorCode)).toBe(
      "fathom.recording_forbidden",
    );
    expect(await save(f.closer, { calls: [calls[0], { ...calls[1], startMs: calls[0].startMs }] })).toBe(
      "fathom.split_invalid",
    );
    // Only an admin places a call on another closer's booking (crossCloser.test.ts).
    const theirs = await meeting(f, "Sam Okafor", START + 60 * MIN, f.otherId);
    expect(await save(f.closer, { calls: [calls[0], { ...calls[1], meetingId: theirs }] })).toBe(
      "fathom.meeting_forbidden",
    );
    // Nothing changed, and no slice file was left behind.
    const after = await state(f);
    expect(after.dana?.transcriptStorageId).toBeUndefined();
    expect(after.retired).toEqual([]);
    expect(await save(f.admin)).toBe("saved");
  });

  it("keeps a person's changes: a corrected split replaces the old one and a removed meeting stays removed", async () => {
    const f = await fixture();
    await ingest(f);
    const first = await proposed(f);
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: first.source._id,
      expectedRevision: first.detail.partsRevision,
      calls: first.calls,
    });
    const saved = await state(f);
    const filesBefore = await files(f);
    // Only Dana's call was a sales call.
    const second = await proposed(f);
    expect(second.detail.calls.map((c) => c.proposedBy)).toEqual(["saved", "saved"]);
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: saved.source._id,
      expectedRevision: second.detail.partsRevision,
      calls: [second.calls[0]],
    });
    const after = await state(f);
    expect(after.rui).toBeUndefined();
    expect(after.dana!._id).not.toBe(saved.dana!._id);
    // Times are whole seconds; a range saved again as shown keeps its exact lines.
    expect(after.dana!.slice).toMatchObject({
      startLine: saved.dana!.slice!.startLine,
      endLineExclusive: saved.dana!.slice!.endLineExclusive,
    });
    expect(after.source.rejectedMeetingIds).toEqual([f.ruiId]);
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.ruiId })).toBeNull();
    // The old parts' files are gone: two replaced by one.
    expect(await files(f)).toBe(filesBefore - 1);
    for (const old of [saved.dana!, saved.rui!]) expect(await text(f, old._id)).toBe("");
    // Matching again never brings back what a person took off.
    const outcome = await f.t.run((ctx) =>
      applyEvidence(
        ctx,
        after.source._id,
        { links: [{ meetingId: f.ruiId, method: "speaker_name" }], suggestions: [], whole: false },
        NOW,
      ),
    );
    expect(outcome).toBe("untouched");
    expect((await state(f)).rui).toBeUndefined();
  });

  it("links only meetings nobody took off the recording, and only while they are still that person's", async () => {
    const f = await fixture();
    const samId = await meeting(f, "Sam Okafor", START + 80 * MIN);
    const leadOf = (meetingId: Id<"meetings">) =>
      f.t.run(async (ctx) => (await ctx.db.get("opportunities", (await ctx.db.get("meetings", meetingId))!.opportunityId))!.leadId);
    const recordingId = await f.t.run((ctx) =>
      ctx.db.insert("callRecordings", {
        tenantId: f.tenantId,
        recordedByUserId: f.closerId,
        recordedByEmail: "closer@example.com",
        fathomRecordingId: 9,
        url: "https://fathom.video/calls/9",
        shareUrl: "https://fathom.video/share/9",
        title: "Impromptu Zoom Meeting",
        recordingStartAt: START,
        recordingEndAt: START + 90 * MIN,
        inviteeEmails: [],
        matchStatus: "unmatched",
        rejectedMeetingIds: [f.ruiId],
        createdAt: NOW,
      }),
    );
    const lead = { dana: await leadOf(f.danaId), rui: await leadOf(f.ruiId) };
    const apply = () =>
      f.t.run((ctx) =>
        applyEvidence(
          ctx,
          recordingId,
          {
            links: [
              // A person took Rui's meeting off; the evidence for Sam names the person Dana's meeting is with.
              { meetingId: f.ruiId, method: "speaker_name", leadId: lead.rui },
              { meetingId: samId, method: "speaker_name", leadId: lead.dana },
              { meetingId: f.danaId, method: "speaker_name", leadId: lead.dana },
            ],
            suggestions: [f.ruiId],
            whole: false,
          },
          NOW,
        ),
      );
    // A meeting a person took off is a decision about the recording: the matcher leaves all of it alone.
    expect(await apply()).toBe("untouched");
    expect((await rows(f)).filter((r) => r.sourceRecordingId === recordingId)).toEqual([]);
    await f.t.run((ctx) => ctx.db.patch("callRecordings", recordingId, { rejectedMeetingIds: undefined }));
    const outcome = await apply();
    expect(outcome).toBe("shared");
    const after = (await rows(f)).filter((r) => r.sourceRecordingId === recordingId);
    expect(after.map((r) => r.meetingId).sort()).toEqual([f.danaId, f.ruiId].sort());
    expect((await rows(f)).find((r) => r._id === recordingId)?.suggestedMeetingIds).toBeUndefined();
  });

  it("lets a person say the whole recording is one meeting", async () => {
    const f = await fixture();
    await ingest(f);
    const { source } = await state(f);
    // A plain attach never makes a recording of several calls one meeting's.
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, meetingId: f.danaId });
    expect((await state(f)).source.meetingId).toBeUndefined();
    expect(await text(f, source._id)).toBe("");
    const samId = await meeting(f, "Sam Okafor", START + 80 * MIN);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, meetingId: samId });
    const added = await state(f);
    expect(added.source.meetingId).toBeUndefined();
    expect(added.all.find((r) => r.meetingId === samId)).toMatchObject({ sourceRecordingId: source._id, matchMethod: "manual" });
    expect(added.all.find((r) => r.meetingId === samId)?.transcriptStorageId).toBeUndefined();
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, notASalesCall: true });
    await f.admin.mutation(api.fathom.recordings.attach, { recordingId: source._id, meetingId: f.danaId });
    expect((await state(f)).source.meetingId).toBeUndefined();
    // Only the dialog's "It's all one call" does.
    await f.closer.mutation(api.fathom.recordings.attach, {
      recordingId: source._id,
      meetingId: f.danaId,
      wholeRecording: true,
    });
    const after = await state(f);
    expect(after.source).toMatchObject({ meetingId: f.danaId, matchMethod: "manual", scope: "single" });
    expect(after.source.reviewState).toBeUndefined();
    expect(after.all.filter((r) => r.sourceRecordingId && r.matchStatus === "matched")).toEqual([]);
    expect(await text(f, source._id)).toContain("RUI-ONLY");
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.ruiId })).toBeNull();
  });
});

describe("what a person is shown and allowed", () => {
  it("never offers a whole-recording assignment for a recording with two unknown guests", async () => {
    const f = await fixture();
    await ingest(
      f,
      payload({
        transcript: [
          closerLine(0),
          ...talk("iPhone", 1, 20, DANA),
          closerLine(22),
          ...talk("Galaxy S21", 30, 50, RUI),
        ],
      }),
    );
    const [row, ...rest] = await rows(f);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ matchStatus: "unmatched", scope: "shared" });
    expect(await f.closer.query(api.fathom.review.queue, {})).toMatchObject({ recordings: [{ kind: "split", calls: [] }] });
    // The admins' tenant-wide list opens the split dialog for it too.
    expect((await f.admin.query(api.fathom.closerConnections.settings, {})).unmatched).toMatchObject([
      { recordingId: row._id, kind: "split", partsRevision: row.partsRevision ?? 0 },
    ]);
    // Assigning it gives that meeting a waiting part, not the whole recording.
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: row._id, meetingId: f.danaId });
    const after = await state(f);
    expect(after.source.meetingId).toBeUndefined();
    expect(after.dana).toMatchObject({ matchMethod: "manual", sourceRecordingId: row._id });
    expect(after.dana?.transcriptStorageId).toBeUndefined();
    expect(await text(f, row._id)).toBe("");
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toMatchObject({
      part: "waiting",
      url: "",
      sourceRecordingId: row._id,
    });
  });

  it("marks a recording of two prospects shared even when their meetings already have recordings", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      for (const [meetingId, id] of [
        [f.danaId, 901],
        [f.ruiId, 902],
      ] as const)
        await ctx.db.insert("callRecordings", {
          tenantId: f.tenantId,
          recordedByUserId: f.closerId,
          recordedByEmail: "closer@example.com",
          fathomRecordingId: id,
          url: "https://fathom.video/calls/x",
          shareUrl: "https://fathom.video/share/x",
          title: "Earlier recording",
          recordingStartAt: START - 86_400_000,
          recordingEndAt: START - 86_400_000 + 30 * MIN,
          inviteeEmails: [],
          matchStatus: "matched",
          matchMethod: "manual",
          meetingId,
          scope: "single",
          createdAt: NOW - 1,
        });
    });
    await ingest(f);
    const row = (await rows(f)).find((r) => r.fathomRecordingId === 77)!;
    expect(row).toMatchObject({ matchStatus: "unmatched", scope: "shared" });
    expect(row.suggestedMeetingIds).toEqual(expect.arrayContaining([f.danaId, f.ruiId]));
    expect((await f.closer.query(api.fathom.review.queue, {})).recordings.find((r) => r.recordingId === row._id)?.kind).toBe("split");
  });

  it("doesn't let a dialog opened before a decision save over it", async () => {
    const f = await fixture();
    await ingest(f);
    const { source, detail, calls } = await proposed(f);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, notASalesCall: true });
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, notASalesCall: true });
    expect(
      await f.closer
        .action(api.fathom.review.saveSplit, { recordingId: source._id, expectedRevision: detail.partsRevision, calls })
        .then(() => "saved", getErrorCode),
    ).toBe("fathom.split_stale");
    expect((await state(f)).source.matchStatus).toBe("ignored");
  });

  it("refuses a whole-recording decision from a dialog that showed other calls", async () => {
    const f = await fixture();
    await ingest(f);
    const { source } = await state(f);
    const seen = source.partsRevision!;
    const samId = await meeting(f, "Sam Okafor", START + 80 * MIN);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, meetingId: samId });
    for (const decision of [{ notASalesCall: true }, { meetingId: f.danaId, wholeRecording: true }])
      await expect(
        f.closer.mutation(api.fathom.recordings.attach, { recordingId: source._id, expectedRevision: seen, ...decision }),
      ).rejects.toSatisfy((error) => getErrorCode(error) === "fathom.split_stale");
    expect((await state(f)).all.filter((r) => r.sourceRecordingId && r.matchStatus === "matched")).toHaveLength(3);
  });

  it("offers the split dialog only to the closer who recorded it and to admins", async () => {
    const f = await fixture();
    await ingest(f);
    const { source } = await state(f);
    // Dana's meeting goes to another closer, who can't open this closer's recording.
    await f.t.run((ctx) => ctx.db.patch("meetings", f.danaId, { assignedCloserId: f.otherId }));
    const theirs = await f.other.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId });
    expect(theirs).toMatchObject({ part: "waiting" });
    expect(theirs?.sourceRecordingId).toBeUndefined();
    // With the state of its calls, so a decision from the card is checked even if the recording can't be loaded.
    expect(await f.admin.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toMatchObject({
      sourceRecordingId: source._id,
      sourcePartsRevision: source.partsRevision,
    });
  });

  it("doesn't save over a trial answer that arrived while the lines were being stored", async () => {
    const f = await fixture("shadow");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source, detail } = await proposed(f);
    const save = () =>
      f.closer.mutation(internal.fathom.review.applySplit, {
        recordingId: source._id,
        expectedRevision: detail.partsRevision,
        reviewToken: detail.reviewToken,
        parts: [],
      });
    // The trial's answer lands after the dialog loaded: its ranges weren't the ones shown.
    expect(await runSplit(f)).toMatchObject({ status: "agreed" });
    expect(await save()).toBe("stale");
    expect((await state(f)).dana).toBeDefined();
  });

  it("shows the trial's answer even when an older check from another mode sits before it", async () => {
    const f = await fixture("shadow");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source } = await state(f);
    // The first job was queued while the mode was automatic and went stale; the trial's job came after.
    await f.t.run(async (ctx) => {
      const first = (await ctx.db.query("fathomSplitJobs").take(1))[0];
      await ctx.db.patch("fathomSplitJobs", first._id, { status: "stale", mode: "auto" });
      await requestSplit(ctx, source._id, NOW);
    });
    const jobs = await f.t.run((ctx) => ctx.db.query("fathomSplitJobs").take(5));
    expect(jobs.map((j) => [j.mode, j.status])).toEqual([["auto", "stale"], ["shadow", "queued"]]);
    const before = await f.closer.action(api.fathom.review.detail, { recordingId: source._id });
    await f.t.action(internal.fathom.split.run, { jobId: jobs[1]._id });
    const after = await f.closer.action(api.fathom.review.detail, { recordingId: source._id });
    expect(after.calls.map((c) => c.proposedBy)).toEqual(["models", "models"]);
    expect(after.reviewToken).not.toBe(before.reviewToken);
  });

  it("tells two guests who joined under one name apart, without showing their emails", async () => {
    const f = await fixture();
    const alex = (email: string, min: number, text: string) => ({
      speaker: { display_name: "Alex", matched_calendar_invitee_email: email },
      timestamp: stamp(min),
      text,
    });
    await ingest(
      f,
      payload({
        transcript: [
          closerLine(0),
          alex("alex.one@example.com", 1, "First of all thank you for making the time for this today."),
          closerLine(2),
          alex("alex.one@example.com", 20, "Goodbye and thanks again for everything you showed me."),
          alex("alex.two@example.com", 20, "Hi, am I in the right place for the two o'clock call?"),
          closerLine(21),
          alex("alex.two@example.com", 40, "That all sounds good to me, send the details over."),
        ],
      }),
    );
    const [row] = await rows(f);
    const detail = await f.closer.action(api.fathom.review.detail, { recordingId: row._id });
    expect(detail.speakers.map((s) => s.name)).toEqual(["Casey Closer", "Alex (1)", "Alex (2)"]);
    // The first Alex's call through its last second takes in the second Alex's greeting: the check says so.
    const preview = await f.closer.action(api.fathom.review.preview, {
      recordingId: row._id,
      startMs: 1 * MIN,
      endMs: 20 * MIN,
    });
    expect(preview.speakers.map((s) => s.name)).toEqual(["Alex (1)", "Casey Closer", "Alex (2)"]);
    expect(preview.first.map((l) => l.speaker)).toEqual(["Alex (1)", "Casey Closer", "Alex (1)", "Alex (2)"]);
    expect(JSON.stringify([detail, preview])).not.toContain("example.com");

    // A guest really called "Alex (1)" keeps the name, and the same Alex under another spelling stays one speaker.
    const g = await fixture();
    await ingest(
      g,
      payload({
        transcript: [
          closerLine(0),
          alex("alex.one@example.com", 1, "First of all thank you for making the time for this today."),
          { ...alex("alex.one@example.com", 2, "And sorry I was a little late joining."), speaker: { display_name: "ALEX", matched_calendar_invitee_email: "alex.one@example.com" } },
          guestLine("Alex (1)", 3, "I am only here to listen in, carry on without me please."),
          closerLine(21),
          alex("alex.two@example.com", 40, "That all sounds good to me, send the details over."),
        ],
      }),
    );
    const [other] = await rows(g);
    const all = await g.closer.action(api.fathom.review.preview, { recordingId: other._id, startMs: 0, endMs: 60 * MIN });
    expect(all.speakers).toEqual([
      { name: "Casey Closer", words: 26 },
      // Both spellings of the first Alex, counted together.
      { name: "Alex (2)", words: 20 },
      { name: "Alex (1)", words: 12 },
      { name: "Alex (3)", words: 10 },
    ]);
    expect((await g.closer.action(api.fathom.review.detail, { recordingId: other._id })).speakers.map((s) => s.name)).toEqual(
      all.speakers.map((s) => s.name),
    );
  });

  it("suggests no range when someone else speaks in the same second as the call's only line", async () => {
    const f = await fixture();
    await ingest(
      f,
      payload({
        transcript: [
          closerLine(0),
          guestLine("Dana Whitfield", 10, `${DANA}, and that is where we are today.`),
          guestLine("Evelyn Vega", 10, "Sorry, wrong room, I was looking for somebody else entirely today."),
          closerLine(44),
          ...talk("Rui Almeida", 45, 79, RUI),
        ],
      }),
    );
    const { detail } = await proposed(f);
    const dana = detail.calls.find((c) => c.meetingId === f.danaId);
    expect(dana).toMatchObject({ proposedBy: "none" });
    expect(dana?.startMs).toBeUndefined();
  });

  it("asks a person when a check can no longer run on a recording it took out of review", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source } = await state(f);
    expect(source.reviewState).toBeUndefined();
    // Its transcript is removed before the worker starts.
    await f.t.run((ctx) => ctx.db.patch("callRecordings", source._id, { transcriptStorageId: undefined }));
    expect(await f.t.mutation(internal.fathom.split.claim, { jobId: (await job(f))._id })).toBeNull();
    expect(await job(f)).toMatchObject({ status: "stale", reason: "source_gone" });
    expect((await state(f)).source).toMatchObject({ reviewState: "needs_review", reviewReason: "split_needed" });
  });

  it("refuses a mode change from a card that shows another mode", async () => {
    const f = await fixture("auto");
    await expect(
      f.admin.mutation(api.fathom.review.setSplitMode, { mode: "manual", expected: "shadow" }),
    ).rejects.toSatisfy((error) => getErrorCode(error) === "fathom.split_mode_changed");
    expect((await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))?.fathomSplit).toMatchObject({ mode: "auto", epoch: 0 });
    await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "manual", expected: "auto" });
    expect((await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))?.fathomSplit).toMatchObject({ mode: "manual", epoch: 1 });
  });

  it("offers no range for a call whose person comes back after someone else's, and shows who speaks in a range", async () => {
    const f = await fixture();
    await ingest(
      f,
      payload({
        transcript: [
          closerLine(0),
          ...talk("Dana Whitfield", 1, 19, DANA),
          ...talk("Rui Almeida", 45, 69, RUI),
          guestLine("Dana Whitfield", 72, "Sorry, one more question about the payment plan before I go, is that fine?"),
        ],
      }),
    );
    const { source, detail } = await proposed(f);
    expect(detail.calls.map((c) => [c.label, c.proposedBy])).toEqual([
      ["Dana Whitfield", "none"],
      ["Rui Almeida", "speaker"],
    ]);
    const preview = await f.closer.action(api.fathom.review.preview, {
      recordingId: source._id,
      startMs: 1 * MIN,
      endMs: 72 * MIN,
    });
    expect(preview.speakers.map((sp) => sp.name)).toEqual(["Dana Whitfield", "Casey Closer", "Rui Almeida"]);
  });

  it("stops counting a second opinion read from lines that came off the meeting", async () => {
    const f = await fixture();
    await ingest(f);
    const first = await proposed(f);
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: first.source._id,
      expectedRevision: first.detail.partsRevision,
      calls: first.calls,
    });
    const saved = await state(f);
    const opinionId = await f.t.run((ctx) =>
      ctx.db.insert("secondOpinions", {
        tenantId: f.tenantId,
        meetingId: f.danaId,
        recordingId: saved.dana!._id,
        closerUserId: f.closerId,
        trigger: "recording_matched",
        inputKey: `${f.danaId}:${saved.dana!._id}`,
        model: "typesafe/jev-1.13",
        status: "answered",
        attempts: 1,
        verdict: "disagrees",
        reviewState: "open",
        createdAt: NOW,
      } as never),
    );
    // A second check of the same lines is with the model when they come off.
    const inFlightId = await f.t.run(async (ctx) => {
      const { _id, _creationTime, ...first } = (await ctx.db.get("secondOpinions", opinionId))!;
      return ctx.db.insert("secondOpinions", {
        ...first,
        inputKey: `${first.inputKey}:rerun:1`,
        status: "queued",
        verdict: undefined,
        reviewState: undefined,
      });
    });
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: saved.dana!._id, notASalesCall: true });
    // Its answer is dropped when it arrives, and what it cost still counts.
    await f.t.mutation(internal.secondOpinion.run.fail, {
      secondOpinionId: inFlightId,
      attempt: 1,
      failure: "upstream_error",
      retryable: true,
      spentUsd: 0.02,
    });
    expect(await f.t.run((ctx) => ctx.db.get("secondOpinions", inFlightId))).toMatchObject({ status: "skipped", costUsd: 0.02 });
    expect(await scheduled(f, "secondOpinion/run:run")).toEqual([]);
    // Skipped, and its key freed: the same recording back on the meeting would be checked again.
    expect(await f.t.run((ctx) => ctx.db.get("secondOpinions", opinionId))).toMatchObject({
      status: "skipped",
      inputKey: `${f.danaId}:${saved.dana!._id}:withdrawn:${opinionId}`,
    });
    expect((await f.t.run((ctx) => ctx.db.get("secondOpinions", opinionId)))?.reviewState).toBeUndefined();
  });
});

type Sent = { url: string; body: string };
/** A fake gateway: each voter answers "yes" to the places in `yes` (1-based). */
function gateway(answers: {
  gpt: number[];
  claude: number[];
  jev: number[];
  jevCount?: number;
  jevSure?: number;
  jevBusyOnce?: boolean;
  /** GPT answers 200 once with a body that can't be read. */
  gptUnreadableOnce?: boolean;
}) {
  const sent: Sent[] = [];
  let jevBusy = answers.jevBusyOnce === true;
  let gptUnreadable = answers.gptUnreadableOnce === true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = String(init.body);
      sent.push({ url, body });
      const places = (body.match(/C\d+: after line/g) ?? []).length;
      const vote = (yes: number[]) =>
        JSON.stringify({
          boundaries: Array.from({ length: places }, (_, i) => ({ place: i + 1, newConversation: yes.includes(i + 1) })),
          missedBoundaryLine: -1,
        });
      const usage = { input_tokens: 1000, output_tokens: 100, cost: 0.01 };
      if (url.endsWith("/v1/responses") && gptUnreadable) {
        gptUnreadable = false;
        const lost = new Response("{}");
        vi.spyOn(lost, "text").mockRejectedValue(new Error("connection reset"));
        return lost;
      }
      if (url.endsWith("/v1/responses"))
        return Response.json({
          id: "resp_1",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: vote(answers.gpt) }] }],
          usage,
        });
      if (url.endsWith("/v1/messages"))
        return Response.json({ id: "msg_1", content: [{ type: "text", text: vote(answers.claude) }], stop_reason: "end_turn", usage });
      if (url.endsWith("/alpha/decisions")) {
        if (jevBusy) {
          jevBusy = false;
          return new Response("busy", { status: 503 });
        }
        const sure = answers.jevSure ?? 0.95;
        const choice = (c: string) => ({ choice: c, confidence: sure, probabilities: { [c]: sure } });
        return Response.json({
          id: "dec_1",
          answers: {
            ...Object.fromEntries(
              Array.from({ length: places }, (_, i) => [`c${i + 1}`, choice(answers.jev.includes(i + 1) ? "yes" : "no")]),
            ),
            count: choice(String(answers.jevCount ?? 2)),
          },
          usage: { cost: 0.02 },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }),
  );
  return sent;
}
const job = (f: Fixture) => f.t.run(async (ctx) => (await ctx.db.query("fathomSplitJobs").take(5))[0]);
/** Runs a job whose claim a dead worker still holds. */
async function runSplit2(f: Fixture, jobId: Id<"fathomSplitJobs">) {
  await f.t.run((ctx) => ctx.db.patch("fathomSplitJobs", jobId, { claim: { token: "dead", leaseUntil: NOW - 1 } }));
  await f.t.action(internal.fathom.split.run, { jobId });
  return (await job(f))!;
}
async function runSplit(f: Fixture) {
  const queued = await job(f);
  await f.t.action(internal.fathom.split.run, { jobId: queued._id });
  return (await job(f))!;
}

describe("the three-model split check", () => {
  it("gives each part its verified lines when all three agree, and sends no names", async () => {
    const f = await fixture("auto");
    const sent = gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    expect((await state(f)).source.reviewState).toBeUndefined();
    const done = await runSplit(f);
    expect(done).toMatchObject({ status: "agreed", mode: "auto" });
    expect(done.spentMicroUsd).toBe(40_000);
    expect(done.votes.map((v) => [v.voter, v.outcome, v.boundaries])).toEqual([
      ["gpt", "ok", [0]],
      ["claude", "ok", [0]],
      ["jev", "ok", [0]],
    ]);
    expect(sent.map((s) => new URL(s.url).pathname)).toEqual(["/v1/responses", "/v1/messages", "/alpha/decisions"]);
    for (const { body } of sent) {
      for (const name of ["Dana", "Whitfield", "Rui", "Almeida", "Casey"]) expect(body).not.toContain(name);
      expect(body).toContain("Guest A");
      expect(body).toContain('"zdr":true');
    }
    const after = await state(f);
    expect(after.dana).toMatchObject({ slice: { verifiedBy: "consensus", epoch: 0 } });
    const danaText = await text(f, after.dana!._id);
    expect(danaText).toContain("DANA-ONLY");
    for (const phrase of ["RUI-ONLY", "HANDOFF-ONLY"]) expect(danaText).not.toContain(phrase);
    expect(await text(f, after.rui!._id)).not.toContain("DANA-ONLY");
    expect((await scheduled(f, "callInsights/trigger:onMatched")).map((j) => j.args)).toEqual([
      [{ recordingId: after.dana!._id }],
      [{ recordingId: after.rui!._id }],
    ]);
    // No split text or names on the job row.
    expect(JSON.stringify(done)).not.toMatch(/ONLY|Dana|Rui/);
  });

  it.each([
    ["Claude disagrees", { gpt: [1], claude: [], jev: [1] }, "votes_differ"],
    ["Jev counts three conversations", { gpt: [1], claude: [1], jev: [1], jevCount: 3 }, "votes_differ"],
    ["they agree it is one call", { gpt: [], claude: [], jev: [], jevCount: 1 }, "unanchored_guest_in_segment"],
  ] as const)("asks a person when %s", async (_name, answers, reason) => {
    const f = await fixture("auto");
    gateway({ ...answers, gpt: [...answers.gpt], claude: [...answers.claude], jev: [...answers.jev] });
    await ingest(f);
    const filesBefore = await files(f);
    expect(await runSplit(f)).toMatchObject({ status: "disagreed", reason });
    const after = await state(f);
    expect(after.source).toMatchObject({ reviewState: "needs_review", reviewReason: "split_disagreed" });
    expect(after.dana?.transcriptStorageId).toBeUndefined();
    expect(await text(f, after.dana!._id)).toBe("");
    expect(await files(f)).toBe(filesBefore);
  });

  it("keeps a trial run's answer on the job and still asks a person", async () => {
    const f = await fixture("shadow");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    // A dialog opened before the models answered:
    const early = await proposed(f);
    const done = await runSplit(f);
    // It can't preview or save against ranges it never showed.
    const stale = { recordingId: early.source._id, reviewToken: early.detail.reviewToken };
    expect(
      await f.closer.action(api.fathom.review.preview, { ...stale, startMs: 0, endMs: MIN }).then(() => "ok", getErrorCode),
    ).toBe("fathom.split_stale");
    expect(
      await f.closer
        .action(api.fathom.review.saveSplit, { ...stale, expectedRevision: early.detail.partsRevision, calls: early.calls })
        .then(() => "saved", getErrorCode),
    ).toBe("fathom.split_stale");
    expect(done).toMatchObject({ status: "agreed", mode: "shadow" });
    expect(done.result?.map((r) => r.meetingId)).toEqual([f.danaId, f.ruiId]);
    const after = await state(f);
    expect(after.source.reviewState).toBe("needs_review");
    expect(after.dana?.transcriptStorageId).toBeUndefined();
    expect((await proposed(f)).detail.calls.map((c) => c.proposedBy)).toEqual(["models", "models"]);
    expect(await f.admin.query(api.fathom.review.splitSettings, {})).toMatchObject({
      mode: "shadow",
      trial: { agreed: 1, disagreed: 0, spentUsd: 0.04 },
    });
  });

  it("stops serving automatic splits the moment an admin switches them off, and never brings them back", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    await runSplit(f);
    const before = await state(f);
    expect(await text(f, before.dana!._id)).toContain("DANA-ONLY");
    expect(await f.closer.mutation(api.fathom.review.setSplitMode, { mode: "manual" }).then(() => "ok", getErrorCode)).not.toBe("ok");
    await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "manual" });
    // At once, before the cleanup runs:
    expect(await text(f, before.dana!._id)).toBe("");
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toMatchObject({
      part: "waiting",
      transcriptPageCount: 0,
    });
    await f.t.mutation(internal.fathom.review.revokeConsensus, { tenantId: f.tenantId });
    const after = await state(f);
    // The meeting keeps a recording, as a new waiting part: nothing read from the old lines can come back.
    expect(after.dana).toMatchObject({ meetingId: f.danaId });
    expect(after.dana!._id).not.toBe(before.dana!._id);
    expect(after.retired.map((r) => r._id)).toEqual(expect.arrayContaining([before.dana!._id, before.rui!._id]));
    expect(after.dana?.slice).toBeUndefined();
    expect(after.dana?.transcriptStorageId).toBeUndefined();
    expect(after.source.reviewState).toBe("needs_review");
    // Back on: the old answer is from an earlier epoch and a new check is needed.
    await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "auto" });
    expect(await text(f, before.dana!._id)).toBe("");
    expect((await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))?.fathomSplit).toMatchObject({ mode: "auto", epoch: 1 });
  });

  it("keeps what a failed attempt cost when it tries again", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1], jevBusyOnce: true });
    await ingest(f);
    const retrying = await runSplit(f);
    // Jev was busy: GPT and Claude were paid for, and the job waits to try again.
    expect(retrying).toMatchObject({ status: "queued", carriedMicroUsd: 20_000, votes: [] });
    const done = await runSplit(f);
    expect(done).toMatchObject({ status: "agreed" });
    expect(done.spentMicroUsd).toBe(60_000);
  });

  it("keeps a stray word left out of a part when a person saves the same split again", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    const stray = guestLine("iPhone", 4.5, "STRAY-ONLY hello");
    await ingest(f, payload({ transcript: [...sharedTranscript.slice(0, 5), stray, ...sharedTranscript.slice(5)] }));
    await runSplit(f);
    const auto = await state(f);
    expect(auto.dana!.slice).toMatchObject({ verifiedBy: "consensus", omitLines: [5] });
    expect(await text(f, auto.dana!._id)).not.toContain("STRAY-ONLY");
    const { source, detail, calls } = await proposed(f, f.admin);
    expect(detail.calls.map((c) => c.proposedBy)).toEqual(["saved", "saved"]);
    const preview = await f.admin.action(api.fathom.review.preview, {
      recordingId: source._id,
      startMs: calls[0].startMs,
      endMs: calls[0].endMs,
    });
    expect(preview.speakers.map((sp) => sp.name)).not.toContain("iPhone");
    await f.admin.action(api.fathom.review.saveSplit, {
      recordingId: source._id,
      expectedRevision: detail.partsRevision,
      calls,
    });
    const saved = await state(f);
    expect(saved.dana!.slice).toMatchObject({ verifiedBy: "manual", omitLines: [5] });
    expect(await text(f, saved.dana!._id)).not.toContain("STRAY-ONLY");
    expect(await text(f, saved.dana!._id)).toContain("DANA-ONLY");
    // The same times given to another meeting are the same lines, with the same word left out:
    // what the preview showed is what gets saved.
    const samId = await meeting(f, "Sam Okafor", START + 85 * MIN);
    const again = await proposed(f, f.admin);
    await f.admin.action(api.fathom.review.saveSplit, {
      recordingId: source._id,
      expectedRevision: again.detail.partsRevision,
      calls: [{ ...again.calls[0], meetingId: samId }, again.calls[1]],
    });
    const moved = (await state(f)).all.find((r) => r.meetingId === samId)!;
    expect(moved.slice).toMatchObject({ omitLines: [5] });
    expect(await text(f, moved._id)).not.toContain("STRAY-ONLY");
  });

  it("sends a recording to a person when a meeting is added to calls the models already split", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    await runSplit(f);
    const { source } = await state(f);
    const samId = await meeting(f, "Sam Okafor", START + 80 * MIN);
    await f.admin.mutation(api.fathom.recordings.attach, { recordingId: source._id, meetingId: samId });
    const after = await state(f);
    expect(after.source).toMatchObject({ reviewState: "needs_review", reviewReason: "split_needed" });
    expect(await f.t.run((ctx) => ctx.db.query("fathomSplitJobs").take(5))).toHaveLength(1);
    expect(after.dana?.slice?.verifiedBy).toBe("consensus");
  });

  it("keeps the hold for an answer that was sent and couldn't be read", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1], gptUnreadableOnce: true });
    await ingest(f);
    const retrying = await runSplit(f);
    // Claude and Jev are known (30,000); GPT may have been billed, so its whole hold stays counted.
    expect(retrying).toMatchObject({ status: "queued", reason: "gpt_busy" });
    expect(retrying.carriedMicroUsd).toBeGreaterThan(30_000);
  });

  it("refuses no check for what it costs", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const queued = await job(f);
    // Earlier attempts already cost far more than any check does.
    await f.t.run((ctx) => ctx.db.patch("fathomSplitJobs", queued._id, { carriedMicroUsd: 500_000_000 }));
    const done = await runSplit(f);
    expect(done).toMatchObject({ status: "agreed" });
    expect(done.spentMicroUsd).toBeGreaterThan(500_000_000);
  });

  it("deletes the part files of a worker that died", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const queued = await job(f);
    const before = await files(f);
    const orphan = await f.t.run((ctx) => ctx.storage.store(new Blob(["[]"], { type: "application/json" })));
    await f.t.run((ctx) =>
      ctx.db.patch("fathomSplitJobs", queued._id, {
        status: "running",
        claim: { token: "dead", leaseUntil: NOW - 1 },
        stagedStorageIds: [orphan],
      }),
    );
    expect(await files(f)).toBe(before + 1);
    expect(await f.t.mutation(internal.fathom.split.claim, { jobId: queued._id })).not.toBeNull();
    expect(await files(f)).toBe(before);
    expect((await job(f)).stagedStorageIds).toBeUndefined();
    // The next worker's own files are handed over and no longer listed.
    const done = await runSplit2(f, queued._id);
    expect(done).toMatchObject({ status: "agreed" });
    expect(done.stagedStorageIds).toBeUndefined();
    expect(await files(f)).toBe(before + 2);
  });

  it("uses no answer for a meeting that went to another person, or for a transcript that expired", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source, dana, rui } = await state(f);
    const leadOf = (meetingId: Id<"meetings">) =>
      f.t.run(async (ctx) => (await ctx.db.get("opportunities", (await ctx.db.get("meetings", meetingId))!.opportunityId))!.leadId);
    const attempt = (leads: { dana: Id<"leads">; rui: Id<"leads"> }) =>
      f.t.run(async (ctx) => {
        const file = () => ctx.storage.store(new Blob(["[]"], { type: "application/json" }));
        return installConsensus(
          ctx,
          {
            sourceId: source._id,
            expectedRevision: source.partsRevision!,
            epoch: 0,
            ranges: [
              { partId: dana!._id, leadId: leads.dana, startLine: 1, endLineExclusive: 30, startMs: MIN, endMs: 31 * MIN, storageId: await file(), lineCount: 29 },
              { partId: rui!._id, leadId: leads.rui, startLine: 32, endLineExclusive: 67, startMs: 45 * MIN, endMs: 90 * MIN, storageId: await file(), lineCount: 35 },
            ],
          },
          NOW,
        );
      });
    const own = { dana: await leadOf(f.danaId), rui: await leadOf(f.ruiId) };
    // The job read Dana's meeting as Rui's person: it has since become someone else's.
    expect(await attempt({ dana: own.rui, rui: own.rui })).toBe(false);
    await f.t.run((ctx) => ctx.db.patch("callRecordings", source._id, { transcriptExpiresAt: NOW - 1 }));
    expect(await attempt(own)).toBe(false);
    expect((await state(f)).dana?.slice).toBeUndefined();
    await f.t.run((ctx) => ctx.db.patch("callRecordings", source._id, { transcriptExpiresAt: NOW + MIN }));
    expect(await attempt(own)).toBe(true);
  });

  it("asks a person when a recording has had ten checks in one state", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source } = await state(f);
    await f.t.run(async (ctx) => {
      const first = (await ctx.db.query("fathomSplitJobs").take(1))[0];
      const { _id, _creationTime, ...fields } = first;
      await ctx.db.patch("fathomSplitJobs", _id, { status: "stale", mode: "shadow" });
      for (let i = 0; i < 9; i++) await ctx.db.insert("fathomSplitJobs", { ...fields, status: "stale", mode: "shadow" });
      await requestSplit(ctx, source._id, NOW);
    });
    expect((await state(f)).source).toMatchObject({ reviewState: "needs_review", reviewReason: "split_needed" });
    expect(await f.t.run(async (ctx) => (await ctx.db.query("fathomSplitJobs").take(20)).length)).toBe(10);
  });

  it("counts what a worker that died had paid for", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const queued = await job(f);
    await f.t.run((ctx) =>
      ctx.db.patch("fathomSplitJobs", queued._id, {
        status: "running",
        claim: { token: "dead", leaseUntil: NOW - 1 },
        votes: [{ voter: "gpt", outcome: "ok", boundaries: [0], reservedMicroUsd: 90_000, costMicroUsd: 70_000 }],
      }),
    );
    expect(await f.t.mutation(internal.fathom.split.claim, { jobId: queued._id })).not.toBeNull();
    expect(await job(f)).toMatchObject({ status: "running", carriedMicroUsd: 70_000, votes: [] });
  });

  it("counts what a worker that died had paid for when the check no longer applies", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const queued = await job(f);
    // The worker died after one answer, and the calls changed before the next attempt.
    await f.t.run((ctx) =>
      ctx.db.patch("fathomSplitJobs", queued._id, {
        status: "running",
        claim: { token: "dead", leaseUntil: NOW - 1 },
        partsRevision: queued.partsRevision + 1,
        votes: [{ voter: "gpt", outcome: "ok", boundaries: [0], reservedMicroUsd: 90_000, costMicroUsd: 70_000 }],
      }),
    );
    expect(await f.t.mutation(internal.fathom.split.claim, { jobId: queued._id })).toBeNull();
    expect(await job(f)).toMatchObject({ status: "stale", reason: "parts_changed", spentMicroUsd: 70_000 });
  });

  it("gives a check no fourth attempt, however it is started", async () => {
    const f = await fixture("auto");
    const sent = gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const queued = await job(f);
    // The third worker died, and a retry scheduled by the second runs after its lease.
    await f.t.run((ctx) =>
      ctx.db.patch("fathomSplitJobs", queued._id, {
        status: "running",
        attempts: 3,
        claim: { token: "dead", leaseUntil: NOW - 1 },
        votes: [{ voter: "gpt", outcome: "ok", boundaries: [0], reservedMicroUsd: 90_000, costMicroUsd: 70_000 }],
      }),
    );
    const asked = sent.length;
    await f.t.action(internal.fathom.split.run, { jobId: queued._id });
    expect(sent.length).toBe(asked);
    expect(await job(f)).toMatchObject({ status: "failed", reason: "abandoned", attempts: 3, spentMicroUsd: 70_000 });
    expect((await state(f)).source).toMatchObject({ reviewState: "needs_review", reviewReason: "split_failed" });
  });

  it("leaves a split a person made alone", async () => {
    const f = await fixture("auto");
    const sent = gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source, detail, calls } = await proposed(f);
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: source._id,
      expectedRevision: detail.partsRevision,
      calls,
    });
    const saved = await state(f);
    // The job queued at ingest read an older state of the recording.
    expect(await runSplit(f)).toMatchObject({ status: "stale" });
    expect(sent).toEqual([]);
    expect((await state(f)).dana).toMatchObject({ _id: saved.dana!._id, slice: { verifiedBy: "manual" } });
  });
});

/** Runs `change` once, while the three models are being asked. */
function whileVoting(change: () => Promise<unknown>) {
  const ask = globalThis.fetch;
  let pending = true;
  vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
    if (pending) {
      pending = false;
      await change();
    }
    return ask(...args);
  });
}
const DANA_EMAIL = "dana@example.com";
/** Dana joins under her own email, which is her person's: her speaker identifies her by it. */
const emailTranscript = sharedTranscript.map((line) =>
  line.speaker.display_name === "Dana Whitfield"
    ? { ...line, speaker: { ...line.speaker, matched_calendar_invitee_email: DANA_EMAIL } }
    : line,
);
const leadOf = (f: Fixture, meetingId: Id<"meetings">) =>
  f.t.run(async (ctx) => (await ctx.db.get("opportunities", (await ctx.db.get("meetings", meetingId))!.opportunityId))!.leadId);
const claimEmail = (f: Fixture, leadId: Id<"leads">, copies = 1) =>
  f.t.run(async (ctx) => {
    for (let i = 0; i < copies; i++)
      await ctx.db.insert("leadIdentifiers", {
        tenantId: f.tenantId,
        leadId,
        type: "email",
        value: DANA_EMAIL,
        rawValue: DANA_EMAIL,
        source: "manual_entry",
        confidence: "verified",
        createdAt: NOW,
      });
  });

describe("making automatic splits safe to switch on", () => {
  it.each([
    ["nothing changed", null, "agreed", undefined],
    ["another person was given the email", "claimed", "stale", "email_conflict"],
    ["the email's owners can't all be read", "capped", "stale", "email_capped"],
  ] as const)("checks the emails that identify each call at install: %s", async (_name, change, status, reason) => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    const danaLead = await leadOf(f, f.danaId);
    await f.t.run((ctx) => ctx.db.patch("leads", danaLead, { email: DANA_EMAIL }));
    await ingest(f, payload({ transcript: emailTranscript }));
    const filesBefore = await files(f);
    if (change === "claimed") whileVoting(async () => claimEmail(f, await leadOf(f, f.ruiId)));
    // More rows for one email than a check reads.
    if (change === "capped") whileVoting(() => claimEmail(f, danaLead, 17));
    const done = await runSplit(f);
    expect(done).toMatchObject({ status });
    expect(done.reason).toBe(reason);
    // The emails are checked, never kept.
    expect(JSON.stringify(done)).not.toContain(DANA_EMAIL);
    const after = await state(f);
    if (change === null) {
      expect(after.dana).toMatchObject({ slice: { verifiedBy: "consensus" } });
      return;
    }
    expect(after.source).toMatchObject({ reviewState: "needs_review", reviewReason: "split_needed" });
    expect(after.dana?.slice).toBeUndefined();
    expect(after.rui?.slice).toBeUndefined();
    expect(await files(f)).toBe(filesBefore);
  });

  it("installs nothing from a vote that arrives after the mode changed, even back to automatic", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    whileVoting(async () => {
      await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "manual" });
      await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "auto" });
    });
    expect(await runSplit(f)).toMatchObject({ status: "stale", epoch: 0 });
    const after = await state(f);
    expect(after.dana?.slice).toBeUndefined();
    expect(after.rui?.slice).toBeUndefined();
    expect((await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))?.fathomSplit).toMatchObject({ mode: "auto", epoch: 1 });
  });

  it("installs nothing from a worker that started before the deploy and sends no emails", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const before = await state(f);
    const queued = await job(f);
    const storageId = await f.t.run(async (ctx) => {
      await ctx.db.patch("fathomSplitJobs", queued._id, { status: "running", claim: { token: "old", leaseUntil: NOW + 60_000 } });
      return ctx.storage.store(new Blob(["[]"], { type: "application/json" }));
    });
    const used = await f.t.mutation(internal.fathom.split.finish, {
      jobId: queued._id,
      token: "old",
      outcome: "agreed",
      ranges: [
        {
          partId: before.dana!._id,
          meetingId: f.danaId,
          leadId: await leadOf(f, f.danaId),
          startLine: 0,
          endLineExclusive: 1,
          startMs: 0,
          endMs: 1_000,
          omitLines: [],
          lineCount: 1,
          storageId,
        },
      ],
    });
    expect(used).toBe(false);
    expect(await job(f)).toMatchObject({ status: "stale", reason: "email_capped" });
    const after = await state(f);
    expect(after.dana?.slice).toBeUndefined();
    expect(after.source).toMatchObject({ reviewState: "needs_review", reviewReason: "split_needed" });
  });

  it("keeps a split a person saved while the models were voting", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source, detail, calls } = await proposed(f);
    whileVoting(() =>
      f.closer.action(api.fathom.review.saveSplit, { recordingId: source._id, expectedRevision: detail.partsRevision, calls }),
    );
    expect(await runSplit(f)).toMatchObject({ status: "stale" });
    const after = await state(f);
    expect(after.dana).toMatchObject({ slice: { verifiedBy: "manual" } });
    expect(after.rui).toMatchObject({ slice: { verifiedBy: "manual" } });
  });

  it("takes off every automatic split from ended epochs, however many come first from the current one", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      await ctx.db.patch("tenants", f.tenantId, {
        fathomSplit: { mode: "auto", epoch: 2, changedAt: NOW, changedByUserId: f.adminId },
      });
      const sourceId = await insertRecording(ctx, { tenantId: f.tenantId, userId: f.closerId, fathomRecordingId: 900, at: START });
      const { _id: _ignored, _creationTime: _created, ...source } = (await ctx.db.get("callRecordings", sourceId))!;
      const part = (verifiedBy: "consensus" | "manual", epoch?: number) =>
        ctx.db.insert("callRecordings", {
          ...source,
          sourceRecordingId: sourceId,
          matchStatus: "matched",
          slice: { startLine: 0, endLineExclusive: 1, startMs: 0, endMs: MIN, verifiedBy, ...(epoch !== undefined ? { epoch } : {}) },
        });
      // The current epoch's come first, more than one page's worth.
      for (let i = 0; i < 120; i++) await part("consensus", 2);
      for (const epoch of [0, 1]) for (let i = 0; i < 25; i++) await part("consensus", epoch);
      for (let i = 0; i < 3; i++) await part("manual");
    });
    expect(await f.t.query(internal.fathom.review.endedConsensusLeft, { tenantId: f.tenantId })).toEqual({
      found: true,
      complete: true,
    });
    await f.t.mutation(internal.fathom.review.revokeConsensus, { tenantId: f.tenantId });
    await f.t.finishAllScheduledFunctions(vi.runAllTimers);
    const all = await f.t.run((ctx) => ctx.db.query("callRecordings").take(500));
    const live = all.filter((r) => r.sourceRecordingId && r.matchStatus === "matched");
    expect(live.filter((r) => r.slice?.verifiedBy === "consensus").map((r) => r.slice?.epoch)).toEqual(Array(120).fill(2));
    expect(live.filter((r) => r.slice?.verifiedBy === "manual")).toHaveLength(3);
    expect(all.filter((r) => r.matchStatus === "ignored")).toHaveLength(50);
    expect((await scheduled(f, "fathom/review:revokeConsensus")).length).toBeGreaterThan(5);
    expect(await f.t.query(internal.fathom.review.endedConsensusLeft, { tenantId: f.tenantId })).toEqual({
      found: false,
      complete: true,
    });
  });

  it("won't switch automatic splits back on until the last ones are off", async () => {
    const f = await fixture("auto");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    await runSplit(f);
    await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "manual" });
    expect(await f.t.query(internal.fathom.review.endedConsensusLeft, { tenantId: f.tenantId })).toMatchObject({ found: true });
    expect(
      await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "auto" }).then(() => "ok", getErrorCode),
    ).toBe("fathom.split_cleanup_running");
    expect((await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))?.fathomSplit).toMatchObject({ mode: "manual" });
    await f.t.mutation(internal.fathom.review.revokeConsensus, { tenantId: f.tenantId });
    expect(await f.t.query(internal.fathom.review.endedConsensusLeft, { tenantId: f.tenantId })).toEqual({
      found: false,
      complete: true,
    });
    await f.admin.mutation(api.fathom.review.setSplitMode, { mode: "auto" });
    expect((await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))?.fathomSplit).toMatchObject({ mode: "auto", epoch: 1 });
  });
});

describe("the Recordings desk", () => {
  const page = { numItems: 50, cursor: null };
  const list = async (as: Fixture["closer"], lane: "split" | "unmatched") =>
    (await as.query(api.fathom.desk.list, { lane, paginationOpts: page })).page;
  const open = (f: Fixture, recordingId: Id<"callRecordings">, as = f.closer) =>
    as.action(api.fathom.desk.evidence, { recordingId });

  it("lists each recording once, under what there is to do, to its closer and the admins", async () => {
    const f = await fixture("shadow");
    gateway({ gpt: [1], claude: [1], jev: [1] });
    await ingest(f);
    const { source } = await state(f);
    expect(await list(f.admin, "split")).toMatchObject([
      {
        recordingId: source._id,
        group: "set_times",
        calls: ["Dana Whitfield", "Rui Almeida"],
        recorder: { userId: f.closerId, name: "Casey Closer" },
      },
    ]);
    await runSplit(f);
    expect(await list(f.closer, "split")).toMatchObject([{ group: "save_split", calls: ["Dana Whitfield", "Rui Almeida"] }]);
    expect(await list(f.closer, "unmatched")).toEqual([]);
    expect(await list(f.other, "split")).toEqual([]);
    expect(await open(f, source._id, f.other).then(() => "ok", getErrorCode)).toBe("fathom.recording_forbidden");

    // With its transcript gone its times can't be checked, but it still waits for a person: it goes
    // whole on one meeting, or isn't a sales call.
    await f.t.run((ctx) => ctx.db.patch("callRecordings", source._id, { transcriptExpiresAt: NOW }));
    expect(await list(f.admin, "split")).toMatchObject([{ recordingId: source._id, group: "find_meeting" }]);
    expect((await list(f.admin, "split"))[0].transcriptUntil).toBeUndefined();
    expect(await open(f, source._id)).toMatchObject({ transcript: "gone", speakers: [], opening: [] });
  });

  it("shows whose call each one is, and a guest nobody has claimed", async () => {
    const f = await fixture();
    await ingest(f, payload({ transcript: [...sharedTranscript, ...talk("Carlos Perez", 82, 88, "CARLOS-ONLY")] }));
    const first = await proposed(f);
    const before = await open(f, first.source._id);
    // Nothing is agreed yet, so nobody is outside it.
    expect(before).toMatchObject({ calls: [{ agreed: false }, { agreed: false }], unclaimed: [] });
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: first.source._id,
      expectedRevision: first.detail.partsRevision,
      calls: first.calls,
    });
    const after = await open(f, first.source._id);
    expect(after.calls).toMatchObject([
      { label: "Dana Whitfield", agreed: true, identified: true, speakers: ["Dana Whitfield"] },
      { label: "Rui Almeida", agreed: true, identified: true, speakers: ["Rui Almeida"] },
    ]);
    expect(after.unclaimed).toEqual([{ name: "Carlos Perez", startMs: 82 * MIN, endMs: 88 * MIN, alone: true }]);
  });

  it("never lets a suggestion take a recording with a second caller, even one who joined early", async () => {
    const f = await fixture();
    // Two bookings for Dana: the matcher can only suggest them.
    const again = await meeting(f, "Dana Whitfield", START + 10 * MIN);
    await f.t.run(async (ctx) => {
      const second = (await ctx.db.get("meetings", again))!;
      const dana = (await ctx.db.get("meetings", f.danaId))!;
      await ctx.db.patch("meetings", second._id, { opportunityId: dana.opportunityId });
      await ctx.db.delete("meetings", f.ruiId);
    });
    const alone = payload({ transcript: singleTranscript });
    await ingest(f, alone);
    const [row] = await rows(f);
    expect((await open(f, row._id)).choices).toMatchObject([
      { meetingId: f.danaId, likeness: "same", severalCalls: false, taken: false, status: "held" },
      { meetingId: again, likeness: "same", severalCalls: false },
    ]);
    // Someone on an iPhone joins before Dana leaves and stays.
    const joined = [...singleTranscript, ...talk("iPhone", 28, 60, RUI)].sort((x, y) => x.timestamp.localeCompare(y.timestamp));
    await ingest(f, payload({ recording_id: 78, transcript: joined }), "two");
    const overlap = (await rows(f)).find((r) => r.fathomRecordingId === 78)!;
    expect(overlap.scope).toBeUndefined();
    expect((await open(f, overlap._id)).choices).toMatchObject([{ severalCalls: true }, { severalCalls: true }]);
  });

  it("takes someone else booked while it ran for a second call, whatever the transcript calls them", async () => {
    const f = await fixture();
    // One "iPhone" throughout, across Dana's booking and Rui's.
    await ingest(f, payload({ transcript: [closerLine(0), ...talk("iPhone", 1, 80, DANA)] }));
    const [row] = await rows(f);
    const choice = async () => (await open(f, row._id)).choices.find((c) => c.meetingId === f.danaId);
    expect(await choice()).toMatchObject({ severalCalls: true, likeness: null });
    // Rui canceled, so it can only be one call.
    await f.t.run((ctx) => ctx.db.patch("meetings", f.ruiId, { status: "canceled" }));
    expect(await choice()).toMatchObject({ severalCalls: false });
    // An agreed split says who was booked and is on no call.
    await f.t.run((ctx) => ctx.db.patch("meetings", f.ruiId, { status: "held" }));
    await f.closer.action(api.fathom.review.saveSplit, {
      recordingId: row._id,
      expectedRevision: row.partsRevision ?? 0,
      calls: [{ meetingId: f.danaId, startMs: 0, endMs: 40 * MIN }],
    });
    expect(await open(f, row._id)).toMatchObject({ choices: [], booked: [{ meetingId: f.ruiId, label: "Rui Almeida" }] });
  });

  it("calls a surname or a first name in common part of a name, and another email another person", () => {
    const alice = { names: ["Alice Brown"], emails: ["alicebrown@example.com"] };
    const like = (name: string, email?: string) => likeness({ name, email }, alice);
    expect([like("Alice Brown"), like("Alice"), like("Alice Brown", "alicebrown@example.com")]).toEqual(["same", "same", "same"]);
    expect([like("Alex Brown"), like("Alice Grey")]).toEqual(["part", "part"]);
    expect([like("Alice Brown", "someone@else.com"), like("iPhone"), like("Carlos Perez")]).toEqual([null, null, null]);
  });

  it("sends a recording with a second guest to the times, even one who spoke in the middle", async () => {
    const f = await fixture();
    await f.t.run((ctx) => ctx.db.patch("meetings", f.ruiId, { status: "canceled" }));
    const middle = [...singleTranscript, ...talk("Galaxy S21", 10, 14, RUI)].sort((x, y) => x.timestamp.localeCompare(y.timestamp));
    await ingest(f, payload({ transcript: middle }));
    const { source, dana } = await state(f);
    // The matcher linked Dana and wants a person to set her times.
    expect([source.scope, dana?.matchMethod]).toEqual(["shared", "speaker_name"]);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: dana!._id, notASalesCall: true });
    await f.t.run((ctx) => ctx.db.patch("callRecordings", source._id, { scope: undefined }));
    const choice = (await open(f, source._id)).choices.find((c) => c.meetingId === f.danaId)!;
    expect(choice).toMatchObject({ likeness: "same", severalCalls: true });
    // Both guests get a row in the editor; no times are guessed across someone else's words.
    expect((await open(f, source._id)).unclaimed).toMatchObject([
      { name: "Dana Whitfield", alone: false, meetingId: f.danaId },
      { name: "Galaxy S21", alone: false },
    ]);
  });

  it("finds the caller among the closer's other days, by name before time", async () => {
    const f = await fixture();
    const jo = await meeting(f, "Jo Martin", START + 4 * 24 * 60 * MIN);
    await meeting(f, "Jo Nolan", START - 5 * 24 * 60 * MIN);
    await ingest(f, payload({ transcript: [closerLine(0), ...talk("Jo Martin", 1, 29, DANA)] }));
    const [row] = await rows(f);
    expect((await open(f, row._id)).choices).toMatchObject([
      { meetingId: jo, likeness: "same" },
      { label: "Dana Whitfield", likeness: null },
      { label: "Rui Almeida", likeness: null },
    ]);
  });

  it("keeps a person's second booking on the list when they canceled several", async () => {
    const f = await fixture();
    for (const minutes of [1, 2, 3, 4]) {
      const id = await meeting(f, "Jo Martin", START + minutes * MIN);
      await f.t.run((ctx) => ctx.db.patch("meetings", id, { status: "canceled" }));
    }
    const first = await meeting(f, "Jo Martin", START + 5 * MIN);
    const second = await meeting(f, "Jo Martin", START + 6 * MIN);
    await ingest(f, payload({ transcript: [closerLine(0), ...talk("Jo Martin", 1, 29, DANA)] }));
    const [row] = await rows(f);
    const { choices } = await open(f, row._id);
    expect(choices).toHaveLength(5);
    expect(choices.slice(0, 2).map((c) => c.meetingId)).toEqual([first, second]);
  });

  it("puts a decision back exactly as it was, once, and only while nothing changed since", async () => {
    const f = await fixture();
    await ingest(f, payload({ transcript: [closerLine(0), ...talk("iPhone", 1, 29, DANA)] }));
    const [row] = await rows(f);
    expect(row).toMatchObject({ matchStatus: "unmatched", suggestedMeetingIds: [f.danaId] });
    const seen = row.partsRevision ?? 0;
    const undo = (as: Fixture["closer"], expectedRevision: number) =>
      as.mutation(api.fathom.desk.reopen, { recordingId: row._id, expectedRevision }).then(() => "ok", getErrorCode);
    for (const decision of [{ meetingId: f.danaId }, { notASalesCall: true }]) {
      const revision = (await f.t.run((ctx) => ctx.db.get("callRecordings", row._id)))!.partsRevision ?? 0;
      await f.closer.mutation(api.fathom.recordings.attach, { recordingId: row._id, expectedRevision: revision, ...decision });
      expect(await undo(f.other, revision + 1)).toBe("fathom.recording_forbidden");
      expect(await undo(f.closer, revision)).toBe("fathom.decision_changed");
      expect(await undo(f.closer, revision + 1)).toBe("ok");
      expect(await undo(f.closer, revision + 1)).toBe("fathom.decision_changed");
    }
    const back = (await f.t.run((ctx) => ctx.db.get("callRecordings", row._id)))!;
    expect(back).toMatchObject({ matchStatus: "unmatched", suggestedMeetingIds: [f.danaId] });
    expect([back.meetingId, back.scope, back.matchedByUserId, back.matchMethod, back.decidedFrom]).toEqual([
      undefined, undefined, undefined, undefined, undefined,
    ]);
    expect(back.partsRevision).toBe(seen + 4);
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId: f.danaId })).toBeNull();
  });

  it("offers no way back from adding a call to a recording that holds several", async () => {
    const f = await fixture();
    const unknown = [closerLine(0), ...talk("iPhone", 1, 20, DANA), closerLine(22), ...talk("Galaxy S21", 30, 50, RUI)];
    await ingest(f, payload({ transcript: unknown }));
    const [row] = await rows(f);
    expect(await list(f.admin, "unmatched")).toMatchObject([{ group: "set_times", calls: [] }]);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: row._id, meetingId: f.danaId });
    const { source } = await state(f);
    expect(
      await f.closer
        .mutation(api.fathom.desk.reopen, { recordingId: row._id, expectedRevision: source.partsRevision! })
        .then(() => "ok", getErrorCode),
    ).toBe("fathom.decision_changed");
  });

  it("refuses a choice made before Magnus matched the recording itself", async () => {
    const f = await fixture();
    await ingest(f, payload({ transcript: [closerLine(0), ...talk("iPhone", 1, 29, DANA)] }));
    const [row] = await rows(f);
    await f.t.run((ctx) =>
      applyEvidence(
        ctx,
        row._id,
        { links: [{ meetingId: f.danaId, method: "speaker_name" }], suggestions: [], whole: true },
        NOW,
      ),
    );
    expect(
      await f.closer
        .mutation(api.fathom.recordings.attach, {
          recordingId: row._id,
          notASalesCall: true,
          expectedRevision: row.partsRevision ?? 0,
        })
        .then(() => "ok", getErrorCode),
    ).toBe("fathom.split_stale");
  });

  it("offers the bookings nearest to the recording, however busy the weeks around it", async () => {
    const f = await fixture();
    for (let i = 0; i < 105; i++) await meeting(f, `Later ${i}`, START + (i + 3) * 60 * MIN);
    const { meetings, capped } = await f.admin.query(api.fathom.recordings.assignmentMeetings, {
      recordedAt: START + 1,
      userId: f.closerId,
    });
    expect(capped).toBe(true);
    expect(meetings.map((m) => m.label)).toEqual(expect.arrayContaining(["Dana Whitfield", "Rui Almeida", "Later 0"]));
    expect(meetings.map((m) => m.label)).not.toContain("Later 104");
  });
});

describe("recordings stored before these rules", () => {
  async function legacy(f: Fixture, transcript: unknown[], fathomRecordingId: number) {
    return f.t.run(async (ctx) => {
      const lines = transcript.map((l) => {
        const line = l as { speaker: { display_name: string; matched_calendar_invitee_email?: string }; timestamp: string; text: string };
        return {
          speaker: line.speaker.display_name,
          ...(line.speaker.matched_calendar_invitee_email ? { email: line.speaker.matched_calendar_invitee_email } : {}),
          timestamp: line.timestamp,
          text: line.text,
        };
      });
      const transcriptStorageId = await ctx.storage.store(new Blob([JSON.stringify(lines)], { type: "application/json" }));
      return ctx.db.insert("callRecordings", {
        tenantId: f.tenantId,
        recordedByUserId: f.closerId,
        recordedByEmail: "closer@example.com",
        recorderDisplayName: "Casey Closer",
        fathomRecordingId,
        url: "https://fathom.video/calls/1",
        shareUrl: "https://fathom.video/share/1",
        title: "Impromptu Zoom Meeting",
        recordingStartAt: START,
        recordingEndAt: START + 90 * MIN,
        inviteeEmails: [],
        transcriptStorageId,
        transcriptLineCount: lines.length,
        transcriptExpiresAt: START + 90 * 86_400_000,
        summaryMarkdown: SUMMARY,
        matchStatus: "matched",
        matchMethod: "time_only",
        meetingId: fathomRecordingId === 1 ? f.danaId : f.ruiId,
        matchedAt: NOW,
        createdAt: NOW - fathomRecordingId,
      });
    });
  }

  it("turns one that shows a second caller into a source, and leaves a single call as it was", async () => {
    const f = await fixture();
    const sharedId = await legacy(f, sharedTranscript, 1);
    const singleId = await legacy(f, [closerLine(0), ...talk("Rui Almeida", 1, 29, RUI)], 2);
    expect(await f.t.query(internal.fathom.recovery.unassessedCount, {})).toMatchObject({ unassessed: 2, complete: true });
    // A dry run reports and writes nothing.
    expect(await f.t.action(internal.fathom.recovery.assessLegacy, { dryRun: true })).toEqual({
      single: 1,
      shared: 1,
      skipped: 0,
      done: true,
    });
    expect(await f.t.query(internal.fathom.recovery.unassessedCount, {})).toMatchObject({ unassessed: 2, complete: true });
    await f.t.action(internal.fathom.recovery.assessLegacy, { dryRun: false });
    expect(await f.t.query(internal.fathom.recovery.unassessedCount, {})).toMatchObject({ unassessed: 0, complete: true });
    const all = await rows(f);
    expect(all.find((r) => r._id === singleId)).toMatchObject({ meetingId: f.ruiId, scope: "single", matchMethod: "time_only" });
    const source = all.find((r) => r._id === sharedId)!;
    expect(source).toMatchObject({ scope: "shared", reviewState: "needs_review" });
    expect(source.meetingId).toBeUndefined();
    expect(all.find((r) => r.sourceRecordingId === sharedId)).toMatchObject({
      meetingId: f.danaId,
      matchMethod: "time_only",
    });
    expect(await text(f, sharedId)).toBe("");
    expect(await text(f, singleId)).toContain("RUI-ONLY");
    // Running it again changes nothing.
    await f.t.action(internal.fathom.recovery.assessLegacy, { dryRun: false });
    expect(await rows(f)).toEqual(all);
  });

  it("sends a time-only match to a person when the one who spoke gave another full name", async () => {
    const f = await fixture();
    const wrongId = await legacy(f, [closerLine(0), ...talk("Evelyn Vega", 1, 29, RUI)], 1);
    await f.t.action(internal.fathom.recovery.assessLegacy, { dryRun: false });
    const all = await rows(f);
    expect(all.find((r) => r._id === wrongId)).toMatchObject({ scope: "shared", reviewState: "needs_review" });
    expect(await text(f, wrongId)).toBe("");
    // A match by meeting link is no better: a closer who stays in one room has the same link on every call.
    const h = await fixture();
    const linkId = await legacy(h, [closerLine(0), ...talk("Evelyn Vega", 1, 29, RUI)], 1);
    await h.t.run((ctx) => ctx.db.patch("callRecordings", linkId, { matchMethod: "time_url" }));
    await h.t.action(internal.fathom.recovery.assessLegacy, { dryRun: false });
    expect((await rows(h)).find((r) => r._id === linkId)).toMatchObject({ scope: "shared", reviewState: "needs_review" });
    // An unnamed device on a time-only match stays as it was: nothing says it is someone else.
    const g = await fixture();
    const deviceId = await legacy(g, [closerLine(0), ...talk("iPhone", 1, 29, DANA)], 1);
    await g.t.action(internal.fathom.recovery.assessLegacy, { dryRun: false });
    expect((await rows(g)).find((r) => r._id === deviceId)).toMatchObject({ scope: "single", meetingId: g.danaId });
  });

  it("sends a match to a person when the one who spoke carries another booked person's email", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const rui = (await ctx.db.get("meetings", f.ruiId))!;
      const deal = (await ctx.db.get("opportunities", rui.opportunityId))!;
      await ctx.db.insert("leadIdentifiers", {
        tenantId: f.tenantId,
        leadId: deal.leadId,
        type: "email",
        value: "rui@client.test",
        rawValue: "rui@client.test",
        confidence: "verified",
        source: "manual_entry",
        createdAt: NOW,
      });
    });
    const lines = [
      closerLine(0),
      ...talk("R", 1, 29, RUI).map((l) =>
        l.speaker.display_name === "R"
          ? { ...l, speaker: { display_name: "R", matched_calendar_invitee_email: "rui@client.test" } }
          : l,
      ),
    ];
    // Matched to Dana's meeting; the speaker is Rui by email.
    const id = await legacy(f, lines, 1);
    await f.t.action(internal.fathom.recovery.assessLegacy, { dryRun: false });
    expect((await rows(f)).find((r) => r._id === id)).toMatchObject({ scope: "shared", reviewState: "needs_review" });
  });

  it("doesn't give a transcript to a recording a person assigned while Fathom was answering", async () => {
    const f = await fixture();
    // Stored with no transcript, as when Fathom had none yet.
    await f.t.run((ctx) =>
      ctx.db.insert("callRecordings", {
        tenantId: f.tenantId,
        recordedByUserId: f.closerId,
        recordedByEmail: "closer@example.com",
        fathomRecordingId: 5,
        url: "https://fathom.video/calls/5",
        shareUrl: "https://fathom.video/share/5",
        title: "Impromptu Zoom Meeting",
        recordingStartAt: START,
        recordingEndAt: START + 30 * MIN,
        inviteeEmails: [],
        matchStatus: "unmatched",
        createdAt: NOW,
      }),
    );
    const [row] = await rows(f);
    await f.admin.mutation(api.fathom.recordings.attach, { recordingId: row._id, meetingId: f.danaId });
    const storageId = await f.t.run((ctx) => ctx.storage.store(new Blob(["[]"], { type: "application/json" })));
    expect(await f.t.mutation(internal.fathom.recovery.installTranscript, { recordingId: row._id, storageId, lineCount: 1 })).toBe(false);
    expect((await rows(f))[0].transcriptStorageId).toBeUndefined();
  });

  it("matches a stored recording again by who spoke, and leaves one a person decided on", async () => {
    const f = await fixture();
    await ingest(f, payload({ transcript: singleTranscript, recording_end_time: new Date(START + 30 * MIN).toISOString() }));
    // Stored unmatched, as if Dana's booking hadn't existed yet.
    await f.t.run(async (ctx) => {
      for (const row of await ctx.db.query("callRecordings").take(5))
        await ctx.db.patch("callRecordings", row._id, {
          meetingId: undefined,
          matchStatus: "unmatched",
          matchMethod: undefined,
          scope: undefined,
        });
    });
    // A decision read from no transcript isn't about the one the recording has by now.
    const [stored] = await rows(f);
    expect(
      await f.t.mutation(internal.fathom.recovery.applyRematch, {
        recordingId: stored._id,
        links: [{ meetingId: f.danaId, method: "time_email" }],
        suggestions: [],
        whole: true,
        several: false,
        transcriptStorageId: null,
      }),
    ).toBe("untouched");
    expect((await rows(f))[0]).toMatchObject({ matchStatus: "unmatched" });
    await f.t.action(internal.fathom.recovery.rematch, { tenantId: f.tenantId, userId: f.closerId });
    expect(await rows(f)).toMatchObject([{ meetingId: f.danaId, matchMethod: "speaker_name", scope: "single" }]);

    await f.admin.mutation(api.fathom.recordings.attach, { recordingId: (await rows(f))[0]._id, notASalesCall: true });
    await f.t.action(internal.fathom.recovery.rematch, { tenantId: f.tenantId, userId: f.closerId });
    expect(await rows(f)).toMatchObject([{ matchStatus: "ignored" }]);
  });

  const bare = (f: Fixture, inviteeEmails: string[] = []) =>
    f.t.run((ctx) =>
      ctx.db.insert("callRecordings", {
        tenantId: f.tenantId,
        recordedByUserId: f.closerId,
        recordedByEmail: "closer@example.com",
        fathomRecordingId: 6,
        url: "https://fathom.video/calls/6",
        shareUrl: "https://fathom.video/share/6",
        title: "Impromptu Zoom Meeting",
        recordingStartAt: START,
        recordingEndAt: START + 30 * MIN,
        inviteeEmails,
        matchStatus: "unmatched",
        createdAt: NOW,
      }),
    );

  it("runs the same page again when Fathom asks to wait, and gives up after five waits", async () => {
    const f = await fixture();
    await bare(f);
    const fetch = vi.spyOn(tokens, "grantFetch").mockRejectedValue(new FathomRetry(30_000, 429));
    try {
      await f.t.action(internal.fathom.recovery.rematch, { tenantId: f.tenantId, userId: f.closerId, matched: 2 });
      expect((await scheduled(f, "fathom/recovery:rematch")).map((job) => job.args[0])).toEqual([
        { tenantId: f.tenantId, userId: f.closerId, cursor: null, matched: 2, retries: 1 },
      ]);
      // The fifth wait was the last: the recording is left for the next run.
      await f.t.action(internal.fathom.recovery.rematch, { tenantId: f.tenantId, userId: f.closerId, retries: 5 });
      expect(await scheduled(f, "fathom/recovery:rematch")).toHaveLength(1);
      expect(await rows(f)).toMatchObject([{ matchStatus: "unmatched" }]);
    } finally {
      fetch.mockRestore();
    }
  });

  it("matches a recording Fathom has no transcript for by who was invited, and waits when Fathom can't be asked", async () => {
    const f = await fixture();
    await f.t.run(async (ctx) => {
      const dana = (await ctx.db.get("meetings", f.danaId))!;
      await ctx.db.patch("leads", (await ctx.db.get("opportunities", dana.opportunityId))!.leadId, { email: "dana@example.com" });
      await ctx.db.patch("fathomCloserConnections", f.connectionId, { status: "needs_reconnect" });
    });
    await bare(f, ["dana@example.com"]);
    // Disconnected: nobody knows whether there is a transcript, so nothing is decided.
    await f.t.action(internal.fathom.recovery.rematch, { tenantId: f.tenantId, userId: f.closerId });
    expect(await rows(f)).toMatchObject([{ matchStatus: "unmatched" }]);
    await f.t.run((ctx) => ctx.db.patch("fathomCloserConnections", f.connectionId, { status: "active" }));
    const fetch = vi.spyOn(tokens, "grantFetch").mockImplementation(async () => Response.json({ transcript: [] }));
    try {
      await f.t.action(internal.fathom.recovery.rematch, { tenantId: f.tenantId, userId: f.closerId });
    } finally {
      fetch.mockRestore();
    }
    expect(await rows(f)).toMatchObject([{ meetingId: f.danaId, matchMethod: "time_email", scope: "single" }]);
  });
});
