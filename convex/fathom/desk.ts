import { paginationOptsValidator } from "convex/server";
import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalQuery, mutation, query, type QueryCtx } from "../_generated/server";
import { onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import { rejectRequest } from "../lib/observability/errors";
import { withdrawOpinions } from "../secondOpinion/trigger";
import { requireTenantUser } from "../requireTenantUser";
import { requireTenantUserFromAction } from "../requireTenantUserFromAction";
import {
  leadsOf,
  nameRelation,
  nameTokens,
  REAL_SPEECH_WORDS,
  staffForRecording,
  staffKind,
  summarizeSpeakers,
  type Speaker,
  type TranscriptTurn,
} from "./evidence";
import { isPart, partsOf } from "./parts";
import { bookingsAround } from "./recordings";
import { HUMAN_DECISION } from "./rules";
import {
  knownRanges,
  lineMs,
  loadAccess,
  reviewTokenOf,
  ROLES,
  sourceLines,
  spanAlone,
  speakerLabels,
  speakerSpans,
  type Access,
} from "./review";
import { anchorsFor, guestFlags } from "./segments";
import { meetingStatus, type TranscriptLine } from "./validators";

/**
 * The Recordings desk: the recordings waiting for a person, and what that
 * person needs to see to decide on one. A closer sees their own, an admin the
 * tenant's. Who spoke is read from the transcript when a recording is opened
 * and never stored.
 */
const PAGE_SIZE = 100;
const PAGE_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;
const EDGE_LINES = 2;
const OPENING_LINES = 6;
const LINE_CHARS = 240;
const MAX_CHOICES = 5;
/** How far a booking may be from the recording when nothing but the time speaks for it. */
const NEARBY_MS = 3 * 60 * 60_000;
/** A closer who starts recording late still has the booking that began just before. */
const STARTED_LATE_MS = 15 * 60_000;

const transcriptUntil = (row: Doc<"callRecordings">) => row.transcriptExpiresAt ?? row.recordingStartAt + 90 * DAY_MS;

/** What the person will press, so the queue can be grouped by it. */
const deskGroup = v.union(
  // Several calls, and the three models agree on the times.
  v.literal("save_split"),
  // Several calls whose times a person sets.
  v.literal("set_times"),
  v.literal("confirm_meeting"),
  v.literal("find_meeting"),
);
const deskRow = v.object({
  recordingId: v.id("callRecordings"),
  group: deskGroup,
  recordedAt: v.number(),
  minutes: v.number(),
  recorder: v.optional(v.object({ userId: v.id("users"), name: v.string() })),
  // Who it is linked to; with `linked` false, the closest suggestion.
  people: v.array(v.string()),
  linked: v.boolean(),
  partsRevision: v.number(),
  // When its transcript is deleted; absent when there is none.
  transcriptUntil: v.optional(v.number()),
});

async function names(ctx: QueryCtx, tenantId: Id<"tenants">, ids: Id<"meetings">[]) {
  const out: string[] = [];
  for (const id of ids) {
    const meeting = await ctx.db.get("meetings", id);
    if (meeting && meeting.tenantId === tenantId) out.push(meeting.leadName ?? "Sales call");
  }
  return out;
}

/**
 * One page of the queue. "split": recordings whose calls need their start and
 * end checked. "unmatched": recordings without a meeting.
 */
export const list = query({
  args: { lane: v.union(v.literal("split"), v.literal("unmatched")), paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(deskRow),
    isDone: v.boolean(),
    continueCursor: v.string(),
    splitCursor: v.optional(v.union(v.string(), v.null())),
    pageStatus: v.optional(v.union(v.literal("SplitRecommended"), v.literal("SplitRequired"), v.null())),
  }),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [...ROLES]);
    const { tenantId } = actor;
    const mine = actor.role === "closer" ? actor.userId : null;
    const rows = ctx.db.query("callRecordings");
    const lane =
      args.lane === "split"
        ? mine
          ? rows.withIndex("by_tenantId_and_recordedByUserId_and_reviewState", (q) =>
              q.eq("tenantId", tenantId).eq("recordedByUserId", mine).eq("reviewState", "needs_review"),
            )
          : rows.withIndex("by_tenantId_and_reviewState", (q) =>
              q.eq("tenantId", tenantId).eq("reviewState", "needs_review"),
            )
        : mine
          ? rows.withIndex("by_tenantId_and_recordedByUserId_and_matchStatus", (q) =>
              q.eq("tenantId", tenantId).eq("recordedByUserId", mine).eq("matchStatus", "unmatched"),
            )
          : rows.withIndex("by_tenantId_and_matchStatus_and_createdAt", (q) =>
              q.eq("tenantId", tenantId).eq("matchStatus", "unmatched"),
            );
    const result = await lane.order("desc").paginate({
      ...args.paginationOpts,
      numItems: Math.max(1, Math.min(args.paginationOpts.numItems, PAGE_SIZE)),
      maximumBytesRead: PAGE_BYTES,
    });
    const now = Date.now();
    const recorders = new Map<Id<"users">, string>();
    const page: Infer<typeof deskRow>[] = [];
    for (const row of result.page) {
      const readable = row.transcriptStorageId !== undefined && transcriptUntil(row) > now;
      let group: Infer<typeof deskGroup>;
      let people: string[];
      if (args.lane === "split") {
        // Its calls are on their meetings and there is no transcript left to cut: nothing to do.
        if (!readable) continue;
        const parts = await partsOf(ctx, row._id);
        people = await names(ctx, tenantId, parts.map((part) => part.meetingId!));
        group = (await reviewTokenOf(ctx, row)).job ? "save_split" : "set_times";
      } else {
        if (row.reviewState === "needs_review") continue;
        people = await names(ctx, tenantId, (row.suggestedMeetingIds ?? []).slice(0, 1));
        group = row.scope === "shared" && readable ? "set_times" : people.length ? "confirm_meeting" : "find_meeting";
      }
      const userId = row.recordedByUserId;
      if (userId && !recorders.has(userId)) {
        const user = await ctx.db.get("users", userId);
        recorders.set(userId, user?.fullName ?? user?.email ?? "Someone who left");
      }
      page.push({
        recordingId: row._id,
        group,
        recordedAt: row.recordingStartAt,
        minutes: Math.max(0, (row.recordingEndAt - row.recordingStartAt) / 60_000),
        ...(userId ? { recorder: { userId, name: recorders.get(userId)! } } : {}),
        people,
        linked: args.lane === "split",
        partsRevision: row.partsRevision ?? 0,
        ...(readable ? { transcriptUntil: transcriptUntil(row) } : {}),
      });
    }
    return {
      page,
      isDone: result.isDone,
      continueCursor: result.continueCursor,
      splitCursor: result.splitCursor,
      pageStatus: result.pageStatus,
    };
  },
});

const booking = v.object({
  meetingId: v.id("meetings"),
  label: v.string(),
  scheduledAt: v.number(),
  status: meetingStatus,
});
type Facts = {
  access: Access;
  shared: boolean;
  url: string;
  summary?: string;
  suggested: Id<"meetings">[];
  /** The closer's bookings within 30 days, for a recording without a meeting. */
  around: Infer<typeof booking>[];
  /** Booked while it ran, not canceled or missed, and without a recording. */
  booked: { meetingId: Id<"meetings">; leadId: Id<"leads">; label: string; scheduledAt: number }[];
};

const recorded = async (ctx: QueryCtx, meetingId: Id<"meetings">) =>
  (await ctx.db
    .query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
    .first()) !== null;

export const facts = internalQuery({
  args: { recordingId: v.id("callRecordings") },
  returns: v.any(),
  handler: async (ctx, args): Promise<Facts> => {
    const { row, access } = await loadAccess(ctx, args.recordingId);
    const booked: Facts["booked"] = [];
    for (const { meetingId, leadId, scheduledAt } of access.candidates) {
      if (scheduledAt < row.recordingStartAt - STARTED_LATE_MS || scheduledAt > row.recordingEndAt) continue;
      const meeting = await ctx.db.get("meetings", meetingId);
      if (!meeting || !mayHaveHappened(meeting.status) || (await recorded(ctx, meetingId))) continue;
      booked.push({ meetingId, leadId, label: meeting.leadName ?? "Sales call", scheduledAt });
    }
    const around =
      row.matchStatus === "unmatched"
        ? await bookingsAround(ctx, {
            tenantId: row.tenantId,
            userId: row.recordedByUserId,
            recordedAt: row.recordingStartAt,
          })
        : { meetings: [] };
    return {
      access,
      shared: row.scope === "shared",
      url: row.shareUrl || row.url,
      ...(row.summaryMarkdown ? { summary: row.summaryMarkdown } : {}),
      suggested: row.suggestedMeetingIds ?? [],
      around: around.meetings,
      booked,
    };
  },
});

/** Which of these meetings already have a recording. */
export const withRecording = internalQuery({
  args: { meetingIds: v.array(v.id("meetings")) },
  returns: v.array(v.id("meetings")),
  handler: async (ctx, args) => {
    const out: Id<"meetings">[] = [];
    for (const id of args.meetingIds) if (await recorded(ctx, id)) out.push(id);
    return out;
  },
});

const mayHaveHappened = (status: Doc<"meetings">["status"]) => status === "held" || status === "scheduled";

/**
 * How much a speaker looks like a booked person. "same": the same name, or
 * their own email. "part": a surname or first name in common, which two
 * people can share. A speaker with an email that isn't theirs is someone else.
 */
export function likeness(
  speaker: { name: string; email?: string },
  person: { names: string[]; emails: string[] },
): "same" | "part" | null {
  const email = speaker.email?.trim().toLowerCase();
  if (email && person.emails.length) return person.emails.includes(email) ? "same" : null;
  const tokens = nameTokens(speaker.name);
  if (!tokens.length) return null;
  if (person.names.some((name) => nameRelation(speaker.name, name))) return "same";
  return person.names.some((name) => nameTokens(name).some((token) => tokens.includes(token))) ? "part" : null;
}

const shownLine = v.object({ at: v.string(), speaker: v.string(), text: v.string() });
const span = v.object({ startMs: v.number(), endMs: v.number() });
const evidenceView = v.object({
  partsRevision: v.number(),
  reviewToken: v.string(),
  shared: v.boolean(),
  url: v.string(),
  summary: v.optional(v.string()),
  durationMs: v.number(),
  // "gone": deleted after 90 days, or Fathom never had one.
  transcript: v.union(v.literal("ready"), v.literal("gone")),
  speakers: v.array(
    v.object({
      name: v.string(),
      // False for a label like "iPhone".
      named: v.boolean(),
      guest: v.boolean(),
      words: v.number(),
      talk: v.array(span),
    }),
  ),
  opening: v.array(shownLine),
  calls: v.array(
    v.object({
      meetingId: v.id("meetings"),
      label: v.string(),
      scheduledAt: v.number(),
      startMs: v.optional(v.number()),
      endMs: v.optional(v.number()),
      // The models agreed on the times, or a person saved them.
      agreed: v.boolean(),
      // Its person is one of the speakers between those times.
      identified: v.boolean(),
      speakers: v.array(v.string()),
      first: v.array(shownLine),
      last: v.array(shownLine),
    }),
  ),
  // Guests who really spoke outside every call above, and when. All of them while no call is linked.
  unclaimed: v.array(
    v.object({
      name: v.string(),
      startMs: v.number(),
      endMs: v.number(),
      // Nobody else speaks between those times.
      alone: v.boolean(),
      // The one unrecorded booking in their name.
      meetingId: v.optional(v.id("meetings")),
    }),
  ),
  // Booked while it ran, on no call above, and without a recording of their own.
  booked: v.array(v.object({ meetingId: v.id("meetings"), label: v.string(), scheduledAt: v.number() })),
  // The bookings it could be, likeliest first. Empty once calls are linked.
  choices: v.array(
    v.object({
      ...booking.fields,
      // It already has another recording.
      taken: v.boolean(),
      likeness: v.union(v.literal("same"), v.literal("part"), v.null()),
      // Someone else is on it too, so the whole recording isn't known to be this meeting's.
      severalCalls: v.boolean(),
    }),
  ),
  // The same question when nobody on it is identified.
  severalCalls: v.boolean(),
});
export type DeskEvidence = Infer<typeof evidenceView>;

/** When one speaker talks, with the short pauses closed so it can be drawn. */
function talkOf(turns: TranscriptTurn[], speaker: number, durationMs: number) {
  const pause = Math.max(2 * 60_000, durationMs / 40);
  const out: Infer<typeof span>[] = [];
  turns.forEach((turn, line) => {
    if (turn.speaker !== speaker || turn.words === 0) return;
    const endMs = Math.min(turns[line + 1]?.atMs ?? durationMs, turn.atMs + 30_000);
    const last = out[out.length - 1];
    if (last && turn.atMs - last.endMs <= pause) last.endMs = Math.max(last.endMs, endMs);
    else out.push({ startMs: turn.atMs, endMs: Math.max(endMs, turn.atMs) });
  });
  return out;
}

export function readEvidence(f: Facts, lines: TranscriptLine[]): DeskEvidence {
  const a = f.access;
  const staff = staffForRecording(a.staff, a);
  const { speakers, turns } = summarizeSpeakers(lines.map((l) => ({ ...l, atMs: lineMs(l.timestamp) })));
  const label = speakerLabels(lines);
  const nameOf = (s: Speaker) => label({ speaker: s.name, email: s.email });
  const show = (l: TranscriptLine) => ({ at: l.timestamp, speaker: label(l), text: l.text.slice(0, LINE_CHARS) });
  // Anyone not proven to be staff: a prospect can share a team member's name.
  const guest = guestFlags(speakers, staff);

  // Who each speaker is, among everyone booked around the recording.
  const leads = leadsOf(a.candidates);
  const byLead = new Map(
    anchorsFor({
      recordingStartAt: a.recordingStartAt,
      speakers,
      staff,
      parts: leads.map((lead) => ({ part: lead.leadId, leadId: lead.leadId })),
      leads,
    }).map((p) => [p.part, p.anchors]),
  );

  const known = knownRanges(a, lines);
  const spans = speakerSpans(a, lines, speakers, staff);
  const covered = new Set<number>();
  const calls = a.calls.map((call): DeskEvidence["calls"][number] => {
    const base = { meetingId: call.meetingId, label: call.label, scheduledAt: call.scheduledAt };
    const range = known.get(call.meetingId);
    if (!range) {
      const guess = spans.get(call.meetingId);
      return { ...base, ...(guess ?? {}), agreed: false, identified: false, speakers: [], first: [], last: [] };
    }
    const omit = new Set(range.omitLines ?? []);
    const inside: number[] = [];
    for (let line = range.startLine; line < range.endLineExclusive; line++) {
      covered.add(line);
      if (!omit.has(line)) inside.push(line);
    }
    const spoke = new Set(inside.filter((line) => turns[line].words > 0).map((line) => turns[line].speaker));
    const anchors = call.leadId ? (byLead.get(call.leadId) ?? []) : [];
    return {
      ...base,
      startMs: lineMs(lines[range.startLine].timestamp),
      endMs: lineMs(lines[range.endLineExclusive - 1].timestamp),
      agreed: true,
      identified: anchors.some((at) => spoke.has(at)),
      speakers: [...spoke].filter((at) => guest[at]).map((at) => nameOf(speakers[at])),
      first: inside.slice(0, EDGE_LINES).map((line) => show(lines[line])),
      last: inside.length > EDGE_LINES ? inside.slice(-EDGE_LINES).map((line) => show(lines[line])) : [],
    };
  });

  const unclaimed: DeskEvidence["unclaimed"] = [];
  // Until every call has its times, nobody is known to be outside them.
  if (calls.every((call) => call.agreed))
    speakers.forEach((speaker, at) => {
      if (!guest[at]) return;
      const outside = turns.filter((turn, line) => turn.speaker === at && turn.words > 0 && !covered.has(line));
      if (outside.reduce((n, turn) => n + turn.words, 0) < REAL_SPEECH_WORDS) return;
      const theirs = f.booked.filter((b) => {
        const person = a.candidates.find((c) => c.meetingId === b.meetingId);
        return person !== undefined && likeness(speaker, person) === "same";
      });
      unclaimed.push({
        ...(theirs.length === 1 ? { meetingId: theirs[0].meetingId } : {}),
        name: nameOf(speaker),
        startMs: outside[0].atMs,
        endMs: outside[outside.length - 1].atMs,
        alone: spanAlone(lines, speakers, staff, [at]) !== null,
      });
    });

  // Guests who really spoke: who a recording is with, and whether it is one call.
  const guests = speakers.flatMap((s, at) => (guest[at] && s.words >= REAL_SPEECH_WORDS ? [at] : []));
  // Not known to be one call with this person: another guest, a guest who is
  // somebody else booked around then, or someone booked while it ran who has no
  // other recording. Transcripts can name two callers "iPhone", or one after
  // the closer, so none of these is enough alone.
  const several = (leadId: Id<"leads"> | null) =>
    f.shared ||
    guests.length > 1 ||
    [...byLead].some(([lead, anchors]) => lead !== leadId && anchors.some((at) => guests.includes(at))) ||
    (leadId
      ? f.booked.some((b) => b.leadId !== leadId && b.scheduledAt >= a.recordingStartAt)
      : new Set(f.booked.map((b) => b.leadId)).size > 1);

  // Their name first, then Magnus's own suggestions, then whoever was booked nearest.
  const choicesFor = (): DeskEvidence["choices"] => {
    const rank = { same: 0, part: 1, none: 2 };
    const distance = (m: { scheduledAt: number }) => Math.abs(m.scheduledAt - a.recordingStartAt);
    // One press assigns the caller's only booking around then, so a second one must make the list.
    const theirs = ({ meeting, best }: { meeting: Infer<typeof booking>; best: string | null }) =>
      best === "same" && mayHaveHappened(meeting.status) && distance(meeting) <= NEARBY_MS;
    return f.around
      .map((meeting) => {
        const candidate = a.candidates.find((c) => c.meetingId === meeting.meetingId);
        const person = candidate ?? { names: [meeting.label], emails: [] };
        const like = guests.map((at) => likeness(speakers[at], person));
        const best = like.find((how) => how === "same") ?? like.find((how) => how === "part") ?? null;
        return { meeting, best, leadId: candidate?.leadId ?? null };
      })
      .filter(
        ({ meeting, best }) => best !== null || f.suggested.includes(meeting.meetingId) || distance(meeting) <= NEARBY_MS,
      )
      .sort(
        (x, y) =>
          rank[x.best ?? "none"] - rank[y.best ?? "none"] ||
          Number(theirs(y)) - Number(theirs(x)) ||
          Number(!f.suggested.includes(x.meeting.meetingId)) - Number(!f.suggested.includes(y.meeting.meetingId)) ||
          distance(x.meeting) - distance(y.meeting),
      )
      .slice(0, MAX_CHOICES)
      .map(({ meeting, best, leadId }) => ({ ...meeting, taken: false, likeness: best, severalCalls: several(leadId) }));
  };

  return {
    partsRevision: a.partsRevision,
    reviewToken: a.reviewToken,
    shared: f.shared,
    url: f.url,
    ...(f.summary ? { summary: f.summary } : {}),
    durationMs: Math.max(a.durationMs, ...speakers.map((s) => s.lastMs)),
    transcript: lines.length ? "ready" : "gone",
    speakers: speakers
      .map((s, at) => ({
        name: nameOf(s),
        named: nameTokens(s.name).length > 0,
        guest: guest[at] && staffKind(s, staff) === null,
        words: s.words,
        talk: talkOf(turns, at, a.durationMs),
      }))
      .filter((s) => s.words > 0),
    opening: lines.filter((l) => l.text.trim()).slice(0, OPENING_LINES).map(show),
    calls,
    unclaimed,
    booked: f.booked.flatMap(({ meetingId, label: name, scheduledAt }) =>
      scheduledAt >= a.recordingStartAt ? [{ meetingId, label: name, scheduledAt }] : [],
    ),
    choices: calls.length ? [] : choicesFor(),
    severalCalls: several(null),
  };
}

/** Everything a person needs to decide on one recording. */
export const evidence = action({
  args: { recordingId: v.id("callRecordings") },
  returns: evidenceView,
  handler: async (ctx, args): Promise<DeskEvidence> => {
    await requireTenantUserFromAction(ctx, [...ROLES]);
    const f: Facts = await ctx.runQuery(internal.fathom.desk.facts, args);
    // A transcript past its 90 days, or one Fathom never had, still leaves the video and the bookings.
    const lines = f.access.storageId ? await sourceLines(ctx, f.access) : [];
    const found = readEvidence(f, lines);
    const taken = new Set<Id<"meetings">>(
      await ctx.runQuery(internal.fathom.desk.withRecording, { meetingIds: found.choices.map((c) => c.meetingId) }),
    );
    return { ...found, choices: found.choices.map((c) => ({ ...c, taken: taken.has(c.meetingId) })) };
  },
});

/** Puts back a decision about a whole recording, as it was before. */
export const reopen = mutation({
  args: { recordingId: v.id("callRecordings"), expectedRevision: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [...ROLES]);
    const row = await ctx.db.get("callRecordings", args.recordingId);
    if (
      !row ||
      row.tenantId !== actor.tenantId ||
      isPart(row) ||
      (actor.role === "closer" && row.recordedByUserId !== actor.userId)
    )
      throw rejectRequest("fathom.recording_forbidden", "You cannot change this recording.");
    const from = row.decidedFrom;
    if (!from || from.revision !== args.expectedRevision || from.revision !== (row.partsRevision ?? 0))
      throw rejectRequest("fathom.decision_changed", "This recording changed since then, so it can't be put back.");
    if (row.meetingId) {
      await onRecordingUnmatchedForInsights(ctx, { recordingId: row._id });
      await withdrawOpinions(ctx, { meetingId: row.meetingId, recordingId: row._id });
    }
    await ctx.db.patch("callRecordings", row._id, {
      meetingId: undefined,
      matchStatus: "unmatched",
      matchMethod: undefined,
      matchedAt: undefined,
      // A person may have decided on it before this: the matcher leaves those alone.
      matchedByUserId: from.matchedByUserId,
      scope: from.scope,
      suggestedMeetingIds: from.suggestedMeetingIds,
      rejectedMeetingIds: from.rejectedMeetingIds,
      decidedFrom: undefined,
      // The undo is a decision too: the matcher leaves the recording alone from now on.
      ...HUMAN_DECISION,
      partsRevision: from.revision + 1,
    });
    return null;
  },
});
