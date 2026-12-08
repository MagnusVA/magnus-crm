import migrationsTest from "@convex-dev/migrations/test";
import rateLimiter from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getErrorCode } from "../../lib/errors";
import { qualifiedLifecycle, registerComponents } from "../../tests/bookingHarness";
import { passHumanMarkCheck } from "../../tests/fathomRuleFixtures";
import { api, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { initialSettings } from "../callInsights/settings";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import {
  assessWhole,
  isStaffOnly,
  matchEvidence,
  REAL_SPEECH_WORDS,
  staffForRecording,
  summarizeSpeakers,
} from "./evidence";
import { evidenceFor, proposeFor, type MatchContext } from "./ingest";
import { applyEvidence, partsOf, type EvidenceProposal } from "./parts";
import { cutCandidates, guestFlags } from "./segments";
import type { TranscriptLine } from "./validators";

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

// Transcripts, as they are stored.
const stamp = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(Math.floor(min % 60)).padStart(2, "0")}:00`;
const SAID = "and that is where the business is today with the clients we have now";
const closerLine = (min: number): TranscriptLine => ({
  speaker: "Casey Closer",
  email: "closer@example.com",
  timestamp: stamp(min),
  text: "Tell me more about how the business is going this year so far.",
});
/** A guest and the closer taking turns, a line a minute. */
const talk = (name: string, from: number, to: number, email?: string): TranscriptLine[] =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    i % 2 === 0
      ? { speaker: name, ...(email ? { email } : {}), timestamp: stamp(from + i), text: `${name} here ${SAID}` }
      : closerLine(from + i),
  );
const byTime = (lines: TranscriptLine[]) => [...lines].sort((x, y) => x.timestamp.localeCompare(y.timestamp));
const call = (name: string, email?: string) => [closerLine(0), ...talk(name, 1, 28, email)];

async function fixture() {
  const t = convexTest({ schema, modules: convexTestModules });
  registerComponents(t);
  rateLimiter.register(t);
  migrationsTest.register(t);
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
    const user = (tenantId: Id<"tenants">, email: string, workosUserId: string, role: "closer" | "tenant_admin", fullName: string) =>
      ctx.db.insert("users", { tenantId, email, workosUserId, role, isActive: true, fullName });
    const closerId = await user(tenantId, "closer@example.com", "user_closer", "closer", "Casey Closer");
    const adminId = await user(tenantId, "admin@example.com", "user_admin", "tenant_admin", "Ada Admin");
    await user(tenantId, "manager@example.com", "user_manager", "tenant_admin", "Morgan Lee");
    const farId = await user(elsewhereId, "far@example.com", "user_far", "tenant_admin", "Far Admin");
    await ctx.db.patch("tenants", tenantId, { callInsights: initialSettings(adminId, NOW) });
    const connectionId = await ctx.db.insert("fathomCloserConnections", {
      tenantId,
      userId: closerId,
      revision: 1,
      status: "active",
      connectedAt: NOW,
    });
    return { tenantId, elsewhereId, closerId, adminId, farId, connectionId };
  });
  const f = {
    t,
    ...ids,
    closer: t.withIdentity({ subject: "user_closer", org_id: "org_test" }),
    admin: t.withIdentity({ subject: "user_admin", org_id: "org_test" }),
  };
  return f;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A person, their deal and a booking with the closer. Every lead is searchable, as the search index needs. */
async function meeting(
  f: Fixture,
  name: string,
  at: number,
  o: { status?: Doc<"meetings">["status"]; email?: string; leadName?: string; tenantId?: Id<"tenants"> } = {},
) {
  return f.t.run(async (ctx) => {
    const tenantId = o.tenantId ?? f.tenantId;
    const leadId = await ctx.db.insert("leads", {
      tenantId,
      status: "active",
      fullName: name,
      ...(o.email ? { email: o.email } : {}),
      searchText: [name, o.email].filter(Boolean).join(" "),
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...qualifiedLifecycle(NOW),
    });
    const opportunityId = await ctx.db.insert("opportunities", {
      tenantId,
      leadId,
      assignedCloserId: f.closerId,
      stage: "booked",
      outcome: "open",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const meetingId = await ctx.db.insert("meetings", {
      tenantId,
      opportunityId,
      assignedCloserId: f.closerId,
      calendlyEventUri: `event-${opportunityId}`,
      calendlyInviteeUri: `invitee-${opportunityId}`,
      scheduledAt: at,
      durationMinutes: 45,
      status: o.status ?? "held",
      createdAt: NOW,
      leadName: o.leadName ?? name,
    });
    return { meetingId, leadId, opportunityId };
  });
}
/** A person in the CRM with no booking. */
const person = (f: Fixture, name: string, email?: string) =>
  f.t.run(async (ctx) => {
    const leadId = await ctx.db.insert("leads", {
      tenantId: f.tenantId,
      status: "active",
      fullName: name,
      ...(email ? { email } : {}),
      searchText: [name, email].filter(Boolean).join(" "),
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...qualifiedLifecycle(NOW),
    });
    if (email)
      await ctx.db.insert("leadIdentifiers", {
        tenantId: f.tenantId,
        leadId,
        type: "email",
        value: email,
        rawValue: email,
        source: "manual_entry",
        confidence: "verified",
        createdAt: NOW,
      });
    return leadId;
  });
const identifier = (f: Fixture, leadId: Id<"leads">, email: string) =>
  f.t.run((ctx) =>
    ctx.db.insert("leadIdentifiers", {
      tenantId: f.tenantId,
      leadId,
      type: "email",
      value: email,
      rawValue: email,
      source: "manual_entry",
      confidence: "verified",
      createdAt: NOW,
    }),
  );

const rules = (f: Fixture, on: { overlap?: boolean; timeName?: boolean; nonSalesList?: boolean }) =>
  f.t.run((ctx) => ctx.db.patch("tenants", f.tenantId, { fathomRules: { ...on, changedAt: NOW } }));
const ALL_ON = { overlap: true, timeName: true, nonSalesList: true };
const list = (f: Fixture, values: string[], revision = 1, tenantId = f.tenantId) =>
  f.t.run((ctx) =>
    ctx.db.patch("tenants", tenantId, {
      fathomNonSales: {
        entries: values.map((value) => (value.includes("@") ? { kind: "email" as const, value } : { kind: "label" as const, value })),
        revision,
        changedAt: NOW,
        changedByUserId: tenantId === f.tenantId ? f.adminId : f.farId,
      },
    }),
  );

let nextId = 500;
/** A stored recording of the closer's with this transcript, nobody having matched it. */
const stored = (f: Fixture, lines: TranscriptLine[], o: { at?: number; minutes?: number; inviteeEmails?: string[] } = {}) =>
  f.t.run(async (ctx) => {
    const at = o.at ?? START;
    const id = ++nextId;
    const storageId = lines.length
      ? await ctx.storage.store(new Blob([JSON.stringify(lines)], { type: "application/json" }))
      : undefined;
    return ctx.db.insert("callRecordings", {
      tenantId: f.tenantId,
      recordedByUserId: f.closerId,
      recordedByEmail: "closer@example.com",
      recorderDisplayName: "Casey Closer",
      fathomRecordingId: id,
      url: `https://fathom.video/calls/${id}`,
      shareUrl: `https://fathom.video/share/${id}`,
      title: "Impromptu Zoom Meeting",
      recordingStartAt: at,
      recordingEndAt: at + (o.minutes ?? 30) * MIN,
      inviteeEmails: o.inviteeEmails ?? [],
      matchStatus: "unmatched",
      createdAt: NOW,
      ...(storageId
        ? { transcriptStorageId: storageId, transcriptLineCount: lines.length, transcriptExpiresAt: at + 90 * 86_400_000 }
        : {}),
    });
  });
const row = (f: Fixture, id: Id<"callRecordings">) => f.t.run(async (ctx) => (await ctx.db.get("callRecordings", id))!);
const runner = (f: Fixture) =>
  ({ runQuery: ((ref: Parameters<typeof f.t.query>[0], args: never) => f.t.query(ref, args)) as unknown as ActionCtx["runQuery"] }) as const;

/** What an action reads for a stored recording, by the tenant's rules now. */
async function propose(f: Fixture, id: Id<"callRecordings">, lines: TranscriptLine[]) {
  const r = await row(f, id);
  const context = (await f.t.query(internal.fathom.recovery.matchContextFor, {
    tenantId: f.tenantId,
    userId: f.closerId,
    recordingStartAt: r.recordingStartAt,
    recordingEndAt: r.recordingEndAt,
  })) as MatchContext;
  return (await proposeFor(runner(f), f.tenantId, context, r, lines)).proposal;
}
/** Applies a proposal as "find matches again" does. */
const commit = async (f: Fixture, id: Id<"callRecordings">, proposal: EvidenceProposal) =>
  f.t.mutation(internal.fathom.recovery.applyRematch, {
    recordingId: id,
    transcriptStorageId: (await row(f, id)).transcriptStorageId ?? null,
    ...proposal,
    several: proposal.several ?? false,
  });
const rematch = (f: Fixture) => f.t.action(internal.fathom.recovery.rematch, { tenantId: f.tenantId, userId: f.closerId });
const live = (f: Fixture, id: Id<"callRecordings">) => f.t.run((ctx) => partsOf(ctx, id));

/** The evidence as `ingest.evidenceFor` built it before the rules (commit 1035e7e1), kept to compare with. */
function oldEvidenceFor(
  context: MatchContext,
  recording: { recordingStartAt: number; recordingEndAt: number; inviteeEmails: string[]; recordedByEmail?: string; recorderDisplayName?: string },
  lines: TranscriptLine[],
) {
  const lineMs = (timestamp: string) => timestamp.split(":").reduce((n, part) => n * 60 + Number(part), 0) * 1000;
  const { speakers, turns } = summarizeSpeakers(lines.map((line) => ({ ...line, atMs: lineMs(line.timestamp) })));
  const staff = staffForRecording(context.staff, recording);
  const { links, suggestions } = matchEvidence({
    recordingStartAt: recording.recordingStartAt,
    inviteeEmails: recording.inviteeEmails,
    speakers,
    candidates: context.candidates,
    overflow: context.overflow,
    staff,
  });
  const linked = new Set(links.map((link) => link.meetingId));
  const whole = assessWhole({
    links,
    speakers,
    turns,
    staff,
    otherBookingsInInterval: context.candidates.filter(
      (c) => !linked.has(c.meetingId) && c.scheduledAt >= recording.recordingStartAt && c.scheduledAt <= recording.recordingEndAt,
    ).length,
  }).whole;
  return {
    links: links.map((link) => ({
      meetingId: link.meetingId,
      leadId: link.leadId,
      method: link.method === "speaker_name" ? ("speaker_name" as const) : ("time_email" as const),
    })),
    suggestions,
    whole,
    several: (
      cutCandidates({
        turns,
        guest: guestFlags(speakers, staff).map((g, i) => g && speakers[i].words >= REAL_SPEECH_WORDS),
        bookingOffsetsMs: [],
      }) ?? [{ reason: "guests_change" }]
    ).some((c) => c.reason === "guests_change"),
    staffOnly: isStaffOnly(speakers, staff),
  };
}

/** A row as a reader sees it, without what differs between two copies or what the rules added. */
const comparable = (r: Doc<"callRecordings">, meetings: Record<string, string>) => {
  const { _id, _creationTime, fathomRecordingId, url, shareUrl, transcriptStorageId, sourceRecordingId, partsRevision, deskReason, ...rest } = r;
  void [_id, _creationTime, fathomRecordingId, url, shareUrl, transcriptStorageId, sourceRecordingId, partsRevision, deskReason];
  return {
    ...rest,
    meetingId: rest.meetingId ? meetings[rest.meetingId] : undefined,
    suggestedMeetingIds: rest.suggestedMeetingIds?.map((id) => meetings[id]),
  };
};

describe("with every rule off", () => {
  it("proposes and writes what the matcher did before the rules, apart from the stored reason and revision", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START, { email: "dana@client.test" });
    const rui = await meeting(f, "Rui Almeida", START + 45 * MIN);
    const canceled = await meeting(f, "Sam Okafor", START + 10 * MIN, { status: "canceled" });
    const names = { [dana.meetingId]: "dana", [rui.meetingId]: "rui", [canceled.meetingId]: "sam" };
    await rules(f, {});
    const cases: { label: string; lines: TranscriptLine[]; minutes?: number; inviteeEmails?: string[] }[] = [
      { label: "one prospect", lines: call("Dana Whitfield") },
      { label: "two prospects one after the other", lines: [...call("Dana Whitfield"), ...talk("Rui Almeida", 45, 79)], minutes: 90 },
      { label: "an unnamed caller", lines: call("iPhone") },
      { label: "a stray word from someone else", lines: byTime([...call("Dana Whitfield"), { speaker: "Galaxy", timestamp: stamp(12), text: "hello" }]) },
      { label: "a hand-off to an unnamed caller", lines: [...call("Dana Whitfield"), ...talk("iPhone", 45, 79)], minutes: 90 },
      { label: "the team alone", lines: [closerLine(0), { speaker: "Morgan Lee", email: "manager@example.com", timestamp: stamp(1), text: SAID }] },
      { label: "no transcript, an invited prospect", lines: [], inviteeEmails: ["dana@client.test"] },
      { label: "a prospect by email", lines: call("Galaxy S21", "dana@client.test") },
    ];
    for (const c of cases) {
      const recording = { recordingStartAt: START, recordingEndAt: START + (c.minutes ?? 30) * MIN, inviteeEmails: c.inviteeEmails ?? [] };
      const context = (await f.t.query(internal.fathom.recovery.matchContextFor, {
        tenantId: f.tenantId,
        userId: f.closerId,
        recordingStartAt: recording.recordingStartAt,
        recordingEndAt: recording.recordingEndAt,
      })) as MatchContext;
      const before = oldEvidenceFor(context, recording, c.lines);
      const { proposal, staffOnly } = evidenceFor(context, recording, c.lines);
      expect({ ...proposal, staffOnly }, c.label).toMatchObject(before);
      expect([proposal.overlap, proposal.listed, proposal.guestEmails, proposal.guestLabel], c.label).toEqual([
        undefined, undefined, undefined, undefined,
      ]);
      // Applied to the same recording in turn, the old shape and the new write the same thing.
      const written = async (apply: (id: Id<"callRecordings">) => Promise<unknown>) => {
        const id = await stored(f, c.lines, c);
        await apply(id);
        const r = await row(f, id);
        const parts = await live(f, id);
        await f.t.run(async (ctx) => {
          const all = await ctx.db
            .query("callRecordings")
            .withIndex("by_sourceRecordingId_and_matchStatus", (q) => q.eq("sourceRecordingId", id))
            .take(10);
          for (const part of all) await ctx.db.delete("callRecordings", part._id);
          await ctx.db.delete("callRecordings", id);
        });
        return { row: comparable(r, names), parts: parts.map((p) => comparable(p, names)), autoRule: r.autoRule };
      };
      const { staffOnly: _old, ...oldShape } = before;
      const oldWrite = await written((id) => f.t.run((ctx) => applyEvidence(ctx, id, oldShape, NOW)));
      const newWrite = await written((id) => commit(f, id, proposal));
      expect(newWrite, c.label).toEqual(oldWrite);
      expect(newWrite.autoRule, c.label).toBeUndefined();
    }
  });

  it("stores why a recording waits, and changes its revision only when what it stores changes", async () => {
    const f = await fixture();
    await meeting(f, "Dana Whitfield", START);
    const lines = call("iPhone");
    const id = await stored(f, lines);
    await rematch(f);
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched", deskReason: "no_link", partsRevision: 1 });
    // The same evidence again stores nothing new.
    await rematch(f);
    await commit(f, id, await propose(f, id, lines));
    expect((await row(f, id)).partsRevision).toBe(1);
    // A second booking nearby is a new suggestion.
    await meeting(f, "Rui Almeida", START + 10 * MIN);
    await rematch(f);
    expect(await row(f, id)).toMatchObject({ partsRevision: 2 });
    expect((await row(f, id)).suggestedMeetingIds).toHaveLength(2);
  });
});

describe("the overlap rule", () => {
  it("no longer lets a canceled booking nobody attended block a whole link, and stamps the link", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START);
    await meeting(f, "Sam Okafor", START + 10 * MIN, { status: "canceled" });
    const lines = call("Dana Whitfield");
    const id = await stored(f, lines);
    // Without the rule, any booking inside the recording makes it a recording of several calls.
    const off = await propose(f, id, lines);
    expect([off.whole, off.overlap]).toEqual([false, undefined]);
    await rules(f, { overlap: true });
    await rematch(f);
    expect(await row(f, id)).toMatchObject({
      meetingId: dana.meetingId,
      matchStatus: "matched",
      scope: "single",
      matchMethod: "speaker_name",
      autoRule: "overlap",
      partsRevision: 1,
    });
    expect(await live(f, id)).toEqual([]);
  });

  it("blocks a booking made between the evidence and the write", async () => {
    const f = await fixture();
    await meeting(f, "Dana Whitfield", START);
    await rules(f, { overlap: true });
    const id = await stored(f, call("Dana Whitfield"));
    const proposal = await propose(f, id, call("Dana Whitfield"));
    expect(proposal.overlap).toMatchObject({ whole: true });
    await meeting(f, "Rui Almeida", START + 15 * MIN, { status: "scheduled" });
    await commit(f, id, proposal);
    const r = await row(f, id);
    expect(r.scope).toBe("shared");
    expect(r.meetingId).toBeUndefined();
  });

  it("blocks a canceled slot whose person is heard, even as a companion the booking names", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START, { leadName: "Dana Whitfield and Bob Berri" });
    await rules(f, { overlap: true });
    const lines = byTime([...call("Dana Whitfield"), { speaker: "bobberri", timestamp: stamp(4), text: SAID }]);
    // With nothing else booked, the named companion is covered and it is one call.
    const covered = await stored(f, lines);
    await commit(f, covered, await propose(f, covered, lines));
    expect(await row(f, covered)).toMatchObject({ meetingId: dana.meetingId, autoRule: "overlap" });
    await f.t.run((ctx) => ctx.db.patch("callRecordings", covered, { meetingId: undefined, matchStatus: "ignored" }));
    // Bob's own canceled slot: he is heard, so it may be his call.
    await meeting(f, "Bob Berri", START + 5 * MIN, { status: "canceled" });
    const heard = await stored(f, lines);
    const proposal = await propose(f, heard, lines);
    expect(proposal.overlap).toMatchObject({ whole: false, reason: "other_booking" });
    await commit(f, heard, proposal);
    expect((await row(f, heard)).meetingId).toBeUndefined();
  });

  it("leaves a recording waiting when a guest's email belongs to someone else", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START, { email: "dana@client.test" });
    await identifier(f, dana.leadId, "dana@client.test");
    await rules(f, { overlap: true });
    const lines = call("Dana Whitfield", "dana@client.test");
    const id = await stored(f, lines);
    const proposal = await propose(f, id, lines);
    expect(proposal.guestEmails).toEqual(["dana@client.test"]);
    // Another person in the CRM has that email too.
    await person(f, "Dana Smith", "dana@client.test");
    await commit(f, id, proposal);
    expect(await row(f, id)).toMatchObject({
      matchStatus: "unmatched",
      deskReason: "not_one_link",
      suggestedMeetingIds: [dana.meetingId],
    });
    expect((await row(f, id)).scope).toBeUndefined();
  });

  it("leaves a recording waiting when the email lookup is capped", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START, { email: "dana@client.test" });
    for (let i = 0; i < 17; i++) await identifier(f, dana.leadId, "dana@client.test");
    await rules(f, { overlap: true });
    const id = await stored(f, call("Dana Whitfield", "dana@client.test"));
    await rematch(f);
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched", deskReason: "overflow" });
  });

  it("keeps the old check for a recording with no transcript, where nobody was heard", async () => {
    const f = await fixture();
    await meeting(f, "Dana Whitfield", START, { email: "dana@client.test" });
    await meeting(f, "Rui Almeida", START + 10 * MIN, { status: "scheduled" });
    await rules(f, { overlap: true });
    const id = await stored(f, [], { inviteeEmails: ["dana@client.test"] });
    const proposal = await propose(f, id, []);
    // Rui's booking inside the recording counts, as it did before the rule.
    expect([proposal.links.length, proposal.whole, proposal.overlap]).toEqual([1, false, undefined]);
    await commit(f, id, proposal);
    expect((await row(f, id)).meetingId).toBeUndefined();
  });

  it("never links a hand-off between two prospects whole, with every rule on", async () => {
    const f = await fixture();
    await meeting(f, "Dana Whitfield", START);
    await meeting(f, "Rui Almeida", START + 45 * MIN, { status: "scheduled" });
    await rules(f, ALL_ON);
    const named = await stored(f, [...call("Dana Whitfield"), ...talk("Rui Almeida", 45, 79)], { minutes: 90 });
    const unnamed = await stored(f, [...call("Dana Whitfield"), ...talk("iPhone", 45, 79)], { at: START + 1, minutes: 90 });
    // The next prospect joins before the first has gone.
    const overlapping = await stored(f, byTime([...call("Dana Whitfield"), ...talk("iPhone", 26, 60)]), { at: START + 2, minutes: 90 });
    await rematch(f);
    for (const id of [named, unnamed, overlapping]) {
      const r = await row(f, id);
      expect(r.meetingId).toBeUndefined();
      expect(r.autoRule).toBeUndefined();
    }
  });
});

describe("placing by time and a resembling name", () => {
  async function bob(f: Fixture) {
    const booked = await meeting(f, "Bob Berri", START, { status: "scheduled" });
    await rules(f, { timeName: true });
    // The same caller, with the same email nobody has, as the cases where something changes below.
    const lines = call("bobberri", "bob@client.test");
    const id = await stored(f, lines);
    return { booked, lines, id };
  }

  it("links the one booking at that time whose person the caller resembles, and learns nothing about them", async () => {
    const f = await fixture();
    const { booked, lines, id } = await bob(f);
    const proposal = await propose(f, id, lines);
    expect(proposal.links).toEqual([{ meetingId: booked.meetingId, leadId: booked.leadId, method: "time_name" }]);
    const identifiers = await f.t.run((ctx) => ctx.db.query("leadIdentifiers").take(50));
    await commit(f, id, proposal);
    expect(await row(f, id)).toMatchObject({
      meetingId: booked.meetingId,
      matchMethod: "time_name",
      autoRule: "time_name",
      scope: "single",
    });
    expect(await f.t.run((ctx) => ctx.db.query("leadIdentifiers").take(50))).toEqual(identifiers);
    expect(await f.t.run((ctx) => ctx.db.get("leads", booked.leadId))).toMatchObject({ fullName: "Bob Berri", searchText: "Bob Berri" });
  });

  it("asks a person when another person in the CRM has that name", async () => {
    const f = await fixture();
    const { booked, id } = await bob(f);
    await person(f, "Bob Berri");
    await rematch(f);
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched", suggestedMeetingIds: [booked.meetingId] });
  });

  type Change = (f: Fixture, booked: { opportunityId: Id<"opportunities"> }) => Promise<unknown>;
  it.each<[string, Change]>([
    ["the meeting goes to another person", async (f, booked) => {
      const other = await person(f, "Bea Other");
      await f.t.run((ctx) => ctx.db.patch("opportunities", booked.opportunityId, { leadId: other }));
    }],
    ["another person claims the caller's email", async (f) => {
      await person(f, "Robert Other", "bob@client.test");
    }],
    ["a second booking appears at that time", async (f) => {
      await meeting(f, "Rui Almeida", START + 5 * MIN, { status: "scheduled" });
    }],
    ["the rule is switched off", async (f) => {
      await rules(f, {});
    }],
  ])("leaves it for a person when %s before the write", async (_case, change) => {
    const f = await fixture();
    const booked = await meeting(f, "Bob Berri", START, { status: "scheduled" });
    await rules(f, { timeName: true });
    const lines = call("bobberri", "bob@client.test");
    const id = await stored(f, lines);
    const proposal = await propose(f, id, lines);
    expect(proposal.links[0]?.method).toBe("time_name");
    await change(f, booked);
    await commit(f, id, proposal);
    const r = await row(f, id);
    expect(r).toMatchObject({ matchStatus: "unmatched", suggestedMeetingIds: [booked.meetingId] });
    expect([r.meetingId, r.autoRule, r.scope]).toEqual([undefined, undefined, undefined]);
  });
});

describe("the never-a-sales-call list", () => {
  // Five hours after the bookings: nothing of the closer's is open around it.
  const AT = START + 5 * 60 * MIN;

  it("sets aside a call with listed contacts only, and gives it back to the desk when withdrawn", async () => {
    const f = await fixture();
    await meeting(f, "Dana Whitfield", START);
    await rules(f, { nonSalesList: true });
    await list(f, ["Pat Partner", "accountant@firm.test"]);
    const lines = byTime([...call("Pat Partner"), ...talk("Books", 3, 9, "accountant@firm.test")]);
    const id = await stored(f, lines, { at: AT });
    await rematch(f);
    expect(await row(f, id)).toMatchObject({
      matchStatus: "ignored",
      deskReason: "listed_contact",
      autoRule: "list",
      partsRevision: 1,
    });
    expect(await f.closer.mutation(api.fathom.withdraw.withdraw, { recordingId: id, expectedRevision: 1 }).then(() => "ok", getErrorCode)).toBe("ok");
    const back = await row(f, id);
    expect(back).toMatchObject({ matchStatus: "unmatched", humanDecided: true });
    expect([back.autoRule, back.deskReason]).toEqual([undefined, undefined]);
  });

  it("keeps a call where a prospect spoke too, or one whose listed label resembles a booked person", async () => {
    const f = await fixture();
    await rules(f, { nonSalesList: true });
    await list(f, ["Pat Partner", "Bob Berri"]);
    const prospect = await stored(f, byTime([...call("Pat Partner"), ...talk("Jo Prospect", 3, 9)]), { at: AT });
    await list(f, ["Pat Partner", "bobberri"], 2);
    const sharesLabel = await stored(f, call("bobberri"), { at: AT + 1 });
    expect((await propose(f, sharesLabel, call("bobberri"))).listed).toEqual({ revision: 2 });
    // A booking an hour later with a person that label resembles: it may be their call.
    await meeting(f, "Bob Berri", AT + 60 * MIN, { status: "scheduled" });
    expect((await propose(f, sharesLabel, call("bobberri"))).listed).toBeUndefined();
    await rematch(f);
    for (const id of [prospect, sharesLabel]) expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched" });
  });

  it("ignores another tenant's list, and keeps a team member's call with a prospect", async () => {
    const f = await fixture();
    await rules(f, { nonSalesList: true });
    await list(f, ["Pat Partner"], 1, f.elsewhereId);
    const elsewhere = await stored(f, call("Pat Partner"), { at: AT });
    await rematch(f);
    expect(await row(f, elsewhere)).toMatchObject({ matchStatus: "unmatched" });

    await list(f, ["Pat Partner", "manager@example.com"]);
    const staffAndProspect = await stored(
      f,
      byTime([...call("Jo Prospect"), { speaker: "Morgan Lee", email: "manager@example.com", timestamp: stamp(2), text: SAID }]),
      { at: AT + 1 },
    );
    await rematch(f);
    expect(await row(f, staffAndProspect)).toMatchObject({ matchStatus: "unmatched" });
  });

  it("leaves a recording waiting when the list changed after the evidence was read", async () => {
    const f = await fixture();
    await rules(f, { nonSalesList: true });
    await list(f, ["Pat Partner"]);
    const lines = call("Pat Partner");
    const id = await stored(f, lines, { at: AT });
    const proposal = await propose(f, id, lines);
    expect(proposal.listed).toEqual({ revision: 1 });
    await list(f, ["Pat Partner", "Someone Else"], 2);
    await commit(f, id, proposal);
    expect(await row(f, id)).toMatchObject({ matchStatus: "unmatched" });
  });
});

describe("a recording a person decided", () => {
  it("is never changed by a rule or by the re-check, after a dismissal and an undo", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START, { status: "scheduled" });
    await meeting(f, "Sam Okafor", START + 10 * MIN, { status: "canceled" });
    const lines = call("Dana Whitfield");
    const id = await stored(f, lines);
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: id, notASalesCall: true, expectedRevision: 0 });
    await f.closer.mutation(api.fathom.desk.reopen, { recordingId: id, expectedRevision: 1 });
    const decided = await row(f, id);
    await passHumanMarkCheck(f.t);
    await rules(f, ALL_ON);
    await list(f, ["Dana Whitfield"]);
    await rematch(f);
    await commit(f, id, {
      links: [{ meetingId: dana.meetingId, method: "time_name", leadId: dana.leadId }],
      suggestions: [],
      whole: true,
      several: false,
    });
    const results = await f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: [id], dryRun: false });
    expect(results).toMatchObject([{ disposition: "skipped", cause: "decided", written: false }]);
    expect(await row(f, id)).toEqual(decided);
  });
});

describe("a recording someone reopened before the mark existed", () => {
  it("is left alone by find matches again until the backfill has marked it, and after", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START);
    const lines = call("Dana Whitfield");
    const id = await stored(f, lines);
    // What the old undo left: nothing matched, no mark, and two changes of revision.
    await f.t.run((ctx) => ctx.db.patch("callRecordings", id, { partsRevision: 2 }));
    const reopened = await row(f, id);
    const proposal = await propose(f, id, lines);
    expect(proposal.links).toMatchObject([{ meetingId: dana.meetingId }]);
    expect(await commit(f, id, proposal)).toBe("untouched");
    await rematch(f);
    expect(await row(f, id)).toEqual(reopened);
    await passHumanMarkCheck(f.t);
    expect(await row(f, id)).toMatchObject({ humanDecided: true, matchStatus: "unmatched" });
    expect(await commit(f, id, proposal)).toBe("untouched");
  });
});

describe("a recording of several calls back to one", () => {
  /** Dana alone on the call, Rui booked inside it: one call, but split before the overlap rule. */
  async function splitOne(f: Fixture) {
    const dana = await meeting(f, "Dana Whitfield", START);
    await meeting(f, "Rui Almeida", START + 20 * MIN, { status: "held" });
    const lines = call("Dana Whitfield");
    const id = await stored(f, lines, { minutes: 40 });
    await rematch(f);
    const [placeholder] = await live(f, id);
    expect(placeholder).toMatchObject({ meetingId: dana.meetingId, matchMethod: "speaker_name" });
    await passHumanMarkCheck(f.t);
    await rules(f, { overlap: true });
    return { dana, id, placeholder };
  }

  it("becomes one call when its only part is a waiting placeholder, and goes back when withdrawn", async () => {
    const f = await fixture();
    const { dana, id, placeholder } = await splitOne(f);
    const before = await row(f, id);
    const { ids } = await f.t.query(internal.fathom.recovery.recheckPage, { tenantId: f.tenantId, lane: "split", cutoff: NOW, cursor: null });
    expect(ids).toEqual([id]);
    const [result] = await f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids, dryRun: false });
    expect(result).toMatchObject({ disposition: "promote", meetingId: dana.meetingId, rule: "promotion", written: true });
    expect(await row(f, id)).toMatchObject({
      meetingId: dana.meetingId,
      matchStatus: "matched",
      scope: "single",
      matchMethod: "speaker_name",
      autoRule: "promotion",
      partsRevision: result.revision,
    });
    expect((await row(f, id)).reviewState).toBeUndefined();
    expect(await live(f, id)).toEqual([]);
    expect(await f.t.run((ctx) => ctx.db.get("callRecordings", placeholder._id))).toMatchObject({ matchStatus: "ignored" });

    expect(await f.t.mutation(internal.fathom.recovery.recheckReverse, { items: [{ recordingId: id, revision: result.revision }] })).toEqual([
      { recordingId: id, outcome: "withdrawn" },
    ]);
    const back = await row(f, id);
    expect(back).toMatchObject({ matchStatus: "matched", scope: "shared", reviewState: before.reviewState, reviewReason: before.reviewReason });
    expect([back.meetingId, back.autoRule, back.humanDecided]).toEqual([undefined, undefined, undefined]);
    const [restored] = await live(f, id);
    expect(restored).toMatchObject({ meetingId: dana.meetingId, matchMethod: "speaker_name", matchedAt: placeholder.matchedAt });
    expect(restored.slice).toBeUndefined();
  });

  it("refuses while another part is live", async () => {
    const f = await fixture();
    const { id } = await splitOne(f);
    const sam = await meeting(f, "Sam Okafor", START + 60 * MIN);
    await f.t.run(async (ctx) => {
      const [{ _id, _creationTime, ...part }] = await partsOf(ctx, id);
      void [_id, _creationTime];
      await ctx.db.insert("callRecordings", { ...part, meetingId: sam.meetingId });
    });
    const before = await row(f, id);
    expect(await f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: [id], dryRun: false })).toMatchObject([
      { disposition: "split", written: false },
    ]);
    expect(await row(f, id)).toEqual(before);
  });

  it("places an unmatched recording of several calls that has no parts, and leaves nothing linked when taken back", async () => {
    const f = await fixture();
    const dana = await meeting(f, "Dana Whitfield", START);
    const id = await stored(f, call("Dana Whitfield"));
    await f.t.run((ctx) => ctx.db.patch("callRecordings", id, { scope: "shared" }));
    await passHumanMarkCheck(f.t);
    const [placed] = await f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: [id], dryRun: false });
    expect(placed).toMatchObject({ disposition: "place", meetingId: dana.meetingId, written: true });
    const linked = await row(f, id);
    expect(linked).toMatchObject({ scope: "single", matchStatus: "matched", meetingId: dana.meetingId });
    expect(linked?.autoRule).toBeUndefined();
    // It had no part before, so taking it back leaves none: the meeting has no recording again.
    expect(
      await f.t.mutation(internal.fathom.recovery.recheckReverse, { items: [{ recordingId: id, revision: placed.revision }] }),
    ).toMatchObject([{ outcome: "withdrawn" }]);
    const back = await row(f, id);
    expect(back).toMatchObject({ matchStatus: "unmatched" });
    expect(back?.meetingId).toBeUndefined();
    expect(
      await f.t.run((ctx) =>
        ctx.db.query("callRecordings").withIndex("by_meetingId", (q) => q.eq("meetingId", dana.meetingId)).take(5),
      ),
    ).toEqual([]);
  });
});

describe("the re-check runner", () => {
  /** Three waiting recordings: one the overlap rule places, one that stays waiting, one with no transcript. */
  async function queue(f: Fixture) {
    const dana = await meeting(f, "Dana Whitfield", START);
    await meeting(f, "Sam Okafor", START + 10 * MIN, { status: "canceled" });
    await meeting(f, "Rui Almeida", START + 4 * 60 * MIN);
    const place = await stored(f, call("Dana Whitfield"));
    const wait = await stored(f, call("iPhone"), { at: START + 4 * 60 * MIN });
    const bare = await stored(f, [], { at: START + 30 * MIN });
    return { dana, place, wait, bare, ids: [place, wait, bare] };
  }
  const tables = (f: Fixture) =>
    f.t.run(async (ctx) => ({
      recordings: await ctx.db.query("callRecordings").take(100),
      meetings: await ctx.db.query("meetings").take(100),
      tenants: await ctx.db.query("tenants").take(10),
      events: await ctx.db.query("domainEvents").take(100),
      jobs: await ctx.db.system.query("_scheduled_functions").take(100),
    }));

  it("says in a dry run what it would do, writing and scheduling nothing, and can read a rule as on", async () => {
    const f = await fixture();
    const q = await queue(f);
    const before = await tables(f);
    const off = await f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: q.ids, dryRun: true });
    expect(off.map((r) => [r.disposition, r.reason ?? r.cause])).toEqual([
      ["split", undefined],
      ["waiting", "no_link"],
      ["skipped", "no_transcript"],
    ]);
    const assumed = await f.t.action(internal.fathom.recovery.recheck, {
      tenantId: f.tenantId,
      ids: q.ids,
      dryRun: true,
      assume: ["overlap"],
    });
    expect(assumed[0]).toMatchObject({ disposition: "place", meetingId: q.dana.meetingId, rule: "overlap", written: false });
    expect(await tables(f)).toEqual(before);
  });

  it("refuses to apply before the backfill's check has passed, or with a rule only assumed", async () => {
    const f = await fixture();
    const q = await queue(f);
    await rules(f, { overlap: true });
    await expect(f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: q.ids, dryRun: false })).rejects.toThrow(
      "backfillFathomHumanDecided",
    );
    await passHumanMarkCheck(f.t);
    await expect(
      f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: q.ids, dryRun: false, assume: ["timeName"] }),
    ).rejects.toThrow("switched on");
    expect((await row(f, q.place)).matchStatus).toBe("unmatched");
  });

  it("applies once, checks out, changes nothing the second time, and is taken back", async () => {
    const f = await fixture();
    const q = await queue(f);
    await passHumanMarkCheck(f.t);
    await rules(f, { overlap: true });
    const first = await f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: q.ids, dryRun: false });
    expect(first.map((r) => [r.disposition, r.written])).toEqual([
      ["place", true],
      ["waiting", false],
      ["skipped", false],
    ]);
    expect(await row(f, q.place)).toMatchObject({ meetingId: q.dana.meetingId, autoRule: "overlap", partsRevision: first[0].revision });
    expect(await f.t.query(internal.fathom.recovery.recheckCheck, { tenantId: f.tenantId, results: first })).toEqual({ ok: true, problems: [] });

    const rows = await tables(f);
    const second = await f.t.action(internal.fathom.recovery.recheck, { tenantId: f.tenantId, ids: q.ids, dryRun: false });
    expect(second.map((r) => [r.disposition, r.cause ?? r.reason])).toEqual([
      ["skipped", "not_waiting"],
      ["waiting", "no_link"],
      ["skipped", "no_transcript"],
    ]);
    expect((await tables(f)).recordings).toEqual(rows.recordings);

    const written = first.filter((r) => r.written).map((r) => ({ recordingId: r.recordingId, revision: r.revision }));
    expect(await f.t.mutation(internal.fathom.recovery.recheckReverse, { items: written })).toEqual([
      { recordingId: q.place, outcome: "withdrawn" },
    ]);
    const reversed = await row(f, q.place);
    expect(reversed.matchStatus).toBe("unmatched");
    expect([reversed.meetingId, reversed.autoRule]).toEqual([undefined, undefined]);
    const { ids } = await f.t.query(internal.fathom.recovery.recheckPage, { tenantId: f.tenantId, lane: "waiting", cutoff: NOW, cursor: null });
    expect(ids).toEqual(expect.arrayContaining(q.ids));
  });

  /** The arguments the runner sends for one recording, read before something changes. */
  async function readForApply(f: Fixture, id: Id<"callRecordings">, lines: TranscriptLine[]) {
    const source = await f.t.query(internal.fathom.recovery.recheckSource, { tenantId: f.tenantId, recordingId: id, assume: [] });
    if ("skip" in source) throw new Error(`skipped: ${source.skip}`);
    const { proposal } = await proposeFor(runner(f), f.tenantId, source.context, source.recording, lines);
    const seen = proposal.links.flatMap((link) => {
      const status = source.context.candidates.find((c) => c.meetingId === link.meetingId)?.status;
      return status ? [{ meetingId: link.meetingId, status }] : [];
    });
    return { tenantId: f.tenantId, recordingId: id, expectedRevision: source.revision, transcriptStorageId: source.storageId, seen, ...proposal };
  }

  it("leaves a recording a person saved during the run, whichever comes first", async () => {
    const f = await fixture();
    const q = await queue(f);
    await passHumanMarkCheck(f.t);
    await rules(f, { overlap: true });
    // The person saves after the run read the recording and before it writes.
    const args = await readForApply(f, q.place, call("Dana Whitfield"));
    await f.closer.mutation(api.fathom.recordings.attach, { recordingId: q.place, notASalesCall: true, expectedRevision: 0 });
    expect(await f.t.mutation(internal.fathom.recovery.recheckApply, args)).toMatchObject({ disposition: "skipped", cause: "decided" });
    expect(await row(f, q.place)).toMatchObject({ matchStatus: "ignored", humanDecided: true });

    // The run writes first: the person's card is stale, and the reversal leaves their later decision alone.
    const other = await stored(f, call("Dana Whitfield"), { at: START + 1 });
    const written = await f.t.mutation(internal.fathom.recovery.recheckApply, await readForApply(f, other, call("Dana Whitfield")));
    expect(written).toMatchObject({ disposition: "place", written: true });
    expect(
      await f.admin
        .mutation(api.fathom.recordings.attach, { recordingId: other, notASalesCall: true, expectedRevision: written.revisionBefore })
        .then(() => "ok", getErrorCode),
    ).toBe("fathom.split_stale");
    await f.closer.mutation(api.fathom.withdraw.withdraw, { recordingId: other, expectedRevision: written.revision });
    expect(await f.t.mutation(internal.fathom.recovery.recheckReverse, { items: [{ recordingId: other, revision: written.revision }] })).toEqual([
      { recordingId: other, outcome: "stale" },
    ]);
    expect(await row(f, other)).toMatchObject({ humanDecided: true, rejectedMeetingIds: [q.dana.meetingId] });
  });

  it("skips a recording whose transcript expired during the run", async () => {
    const f = await fixture();
    const q = await queue(f);
    await passHumanMarkCheck(f.t);
    await rules(f, { overlap: true });
    const args = await readForApply(f, q.place, call("Dana Whitfield"));
    await f.t.run((ctx) => ctx.db.patch("callRecordings", q.place, { transcriptExpiresAt: NOW - 1 }));
    expect(await f.t.mutation(internal.fathom.recovery.recheckApply, args)).toMatchObject({ disposition: "skipped", cause: "expired" });
    expect((await row(f, q.place)).matchStatus).toBe("unmatched");
  });
});
