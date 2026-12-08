import { paginationOptsValidator } from "convex/server";
import { v, type Infer } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalQuery, mutation, query, type QueryCtx } from "../_generated/server";
import { onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { rejectRequest } from "../lib/observability/errors";
import { withdrawOpinions } from "../secondOpinion/trigger";
import { requireTenantUser } from "../requireTenantUser";
import { requireTenantUserFromAction } from "../requireTenantUserFromAction";
import { severalOnRecording } from "../../lib/fathom-desk";
import {
  BOOKING_WINDOW_MS,
  leadsOf,
  MANUAL_ASSIGNMENT_WINDOW_MS,
  nameRelation,
  nameTokens,
  OVERLAP_BEFORE_MS,
  REAL_SPEECH_WORDS,
  resembles,
  splitSuggestions,
  staffForRecording,
  staffKind,
  summarizeSpeakers,
  type Candidate,
  type Speaker,
  type Staff,
  type TranscriptTurn,
} from "./evidence";
import { staffFor } from "./ingest";
import { addWaitingPart, ANOTHERS_BOOKING, isPart, onAnothersBooking, partsOf } from "./parts";
import { bookingsAround } from "./recordings";
import { HUMAN_DECISION, ruleOn } from "./rules";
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
import { deskReason, meetingStatus, type TranscriptLine } from "./validators";
import { mayWithdraw } from "./withdraw";

/**
 * The Recordings desk: the recordings waiting for a person, and what that
 * person needs to see to decide on one. A closer sees their own, an admin the
 * tenant's. Who spoke is read from the transcript when a recording is opened
 * or its row comes into view, and never stored or returned by the list.
 */
const PAGE_SIZE = 100;
const PAGE_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;
const EDGE_LINES = 2;
const OPENING_LINES = 6;
const LINE_CHARS = 240;
const MAX_CHOICES = 5;
/** Rows whose speakers one call reads: about what a queue shows at once. */
const MAX_LABELS = 12;
/** Names shown for one row before "and N others". */
const LABEL_NAMES = 3;
const SET_ASIDE_ROWS = 100;

const transcriptUntil = (row: Doc<"callRecordings">) => row.transcriptExpiresAt ?? row.recordingStartAt + 90 * DAY_MS;
const readableAt = (row: Doc<"callRecordings">, now: number) =>
  row.transcriptStorageId !== undefined && transcriptUntil(row) > now;
const mayHaveHappened = (status: Doc<"meetings">["status"] | undefined) => status === "held" || status === "scheduled";

/** What the person will press, so the queue can be grouped by it. */
const deskGroup = v.union(
  // Magnus put the whole recording on a meeting alone, and it can be taken back.
  v.literal("check_link"),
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
  // The meetings its calls are on. Never who spoke: that is read on demand.
  calls: v.array(v.string()),
  // The booking time points to, shown only as "Suggested: X", never as the row's name.
  suggested: v.optional(v.string()),
  // Magnus put the whole recording on this meeting alone, and this viewer may take it back.
  withdraw: v.optional(v.object({ meeting: v.string(), expectedRevision: v.number() })),
  reason: v.optional(deskReason),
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
 * end checked, with or without a transcript left. "unmatched": recordings
 * without a meeting that aren't in the split lane.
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
      if (isPart(row)) continue;
      const readable = readableAt(row, now);
      let group: Infer<typeof deskGroup>;
      let calls: string[] = [];
      let suggested: string | undefined;
      if (args.lane === "split") {
        // Shown with or without a transcript: without one, a person still
        // puts it on one meeting or says it isn't a sales call.
        calls = await names(ctx, tenantId, (await partsOf(ctx, row._id)).map((part) => part.meetingId!));
        group = !readable ? "find_meeting" : (await reviewTokenOf(ctx, row)).job ? "save_split" : "set_times";
      } else {
        // The split lane shows it.
        if (row.reviewState === "needs_review") continue;
        [suggested] = await names(ctx, tenantId, (row.suggestedMeetingIds ?? []).slice(0, 1));
        group = row.scope === "shared" && readable ? "set_times" : suggested ? "confirm_meeting" : "find_meeting";
      }
      let withdraw: Infer<typeof deskRow>["withdraw"];
      if (row.matchStatus === "matched" && row.meetingId) {
        const [meeting = "Sales call"] = await names(ctx, tenantId, [row.meetingId]);
        if (mayWithdraw(row, actor)) {
          withdraw = { meeting, expectedRevision: row.partsRevision ?? 0 };
          group = "check_link";
        } else calls = [meeting];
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
        calls,
        ...(suggested ? { suggested } : {}),
        ...(withdraw ? { withdraw } : {}),
        ...(row.deskReason ? { reason: row.deskReason } : {}),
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

/**
 * Recordings the never-a-sales-call list set aside, newest first, each with
 * the revision "Reopen" takes it back at. A closer sees their own. Also names
 * the viewer, so the page keeps "Later" apart per tenant and user.
 */
export const setAside = query({
  args: {},
  returns: v.object({
    viewerKey: v.string(),
    rows: v.array(
      v.object({
        recordingId: v.id("callRecordings"),
        recordedAt: v.number(),
        minutes: v.number(),
        recorder: v.optional(v.string()),
        expectedRevision: v.number(),
      }),
    ),
    capped: v.boolean(),
  }),
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, [...ROLES]);
    const read = await readLiveQueryRows(
      ctx.db
        .query("callRecordings")
        .withIndex("by_tenantId_and_autoRule_and_createdAt", (q) =>
          q.eq("tenantId", actor.tenantId).eq("autoRule", "list"),
        )
        .order("desc"),
      SET_ASIDE_ROWS,
    );
    const recorders = new Map<Id<"users">, string>();
    const rows = [];
    for (const row of read.rows) {
      // A retired part is ignored too; only a source is set aside.
      if (row.matchStatus !== "ignored" || isPart(row) || !mayWithdraw(row, actor)) continue;
      const userId = row.recordedByUserId;
      if (userId && !recorders.has(userId)) {
        const user = await ctx.db.get("users", userId);
        recorders.set(userId, user?.fullName ?? user?.email ?? "Someone who left");
      }
      rows.push({
        recordingId: row._id,
        recordedAt: row.recordingStartAt,
        minutes: Math.max(0, (row.recordingEndAt - row.recordingStartAt) / 60_000),
        ...(userId ? { recorder: recorders.get(userId)! } : {}),
        expectedRevision: row.partsRevision ?? 0,
      });
    }
    return { viewerKey: `${actor.tenantId}:${actor.userId}`, rows, capped: read.capped };
  },
});

type LabelSource = { recordingId: Id<"callRecordings">; storageId: Id<"_storage"> | null; staff: Staff | null };

/** Where the transcripts of these rows are, for this viewer: rows they may not open are left out. */
export const labelSources = internalQuery({
  args: { recordingIds: v.array(v.id("callRecordings")) },
  returns: v.any(),
  handler: async (ctx, args): Promise<LabelSource[]> => {
    const actor = await requireTenantUser(ctx, [...ROLES]);
    const now = Date.now();
    const staffBy = new Map<Id<"users">, Staff | null>();
    const out: LabelSource[] = [];
    for (const recordingId of args.recordingIds.slice(0, MAX_LABELS)) {
      const row = await ctx.db.get("callRecordings", recordingId);
      if (
        !row ||
        row.tenantId !== actor.tenantId ||
        isPart(row) ||
        !row.recordedByUserId ||
        (actor.role === "closer" && row.recordedByUserId !== actor.userId)
      )
        continue;
      if (!readableAt(row, now)) {
        out.push({ recordingId, storageId: null, staff: null });
        continue;
      }
      if (!staffBy.has(row.recordedByUserId)) {
        const user = await ctx.db.get("users", row.recordedByUserId);
        staffBy.set(row.recordedByUserId, user && user.tenantId === row.tenantId ? await staffFor(ctx, user) : null);
      }
      const staff = staffBy.get(row.recordedByUserId);
      out.push({ recordingId, storageId: row.transcriptStorageId!, staff: staff ? staffForRecording(staff, row) : null });
    }
    return out;
  },
});

const storedLines = z.array(
  z.object({ speaker: z.string(), email: z.string().optional(), timestamp: z.string(), text: z.string() }),
);

/**
 * Who spoke on each of these rows, for naming them in the queue: the guests,
 * most words first. Read when a row comes into view and never kept.
 */
export const labels = action({
  args: { recordingIds: v.array(v.id("callRecordings")) },
  returns: v.array(
    v.object({
      recordingId: v.id("callRecordings"),
      // False when there is no transcript to read.
      transcript: v.boolean(),
      guests: v.array(v.string()),
      // Guests past the names given.
      more: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    await requireTenantUserFromAction(ctx, [...ROLES]);
    const sources: LabelSource[] = await ctx.runQuery(internal.fathom.desk.labelSources, {
      recordingIds: args.recordingIds.slice(0, MAX_LABELS),
    });
    const out = [];
    for (const source of sources) {
      const blob = source.storageId ? await ctx.storage.get(source.storageId) : null;
      if (!blob || !source.staff) {
        out.push({ recordingId: source.recordingId, transcript: false, guests: [], more: 0 });
        continue;
      }
      const lines: TranscriptLine[] = storedLines.parse(JSON.parse(await blob.text()));
      const staff = source.staff;
      const { speakers } = summarizeSpeakers(lines.map((l) => ({ ...l, atMs: lineMs(l.timestamp) })));
      const label = speakerLabels(lines);
      const guests = speakers
        .filter((s) => s.words > 0 && staffKind(s, staff) === null)
        .sort((a, b) => b.words - a.words)
        .map((s) => label({ speaker: s.name, email: s.email }));
      out.push({
        recordingId: source.recordingId,
        transcript: true,
        guests: guests.slice(0, LABEL_NAMES),
        more: Math.max(0, guests.length - LABEL_NAMES),
      });
    }
    return out;
  },
});

const booking = v.object({
  meetingId: v.id("meetings"),
  label: v.string(),
  scheduledAt: v.number(),
  status: meetingStatus,
});
type Status = Infer<typeof meetingStatus>;
type Facts = {
  access: Access;
  shared: boolean;
  url: string;
  summary?: string;
  suggested: Id<"meetings">[];
  /** Meetings a person took off it or refused. */
  rejected: Id<"meetings">[];
  /** The tenant's `overlap` rule: the matcher's other-booking and companion rules decide "several". */
  overlap: boolean;
  /** The closer's bookings within 30 days, for a recording without a meeting. */
  around: Infer<typeof booking>[];
  /** Booked while it ran (the overlap window), not canceled or missed, and without a recording. */
  booked: { meetingId: Id<"meetings">; leadId: Id<"leads">; label: string; scheduledAt: number }[];
  /** The status of every booking around it and of every call on it. */
  statuses: Record<string, Status>;
  /** Bookings around it that already have a recording. */
  recorded: Id<"meetings">[];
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
    const statuses: Facts["statuses"] = {};
    const taken: Id<"meetings">[] = [];
    const endAt = row.recordingStartAt + access.durationMs;
    for (const { meetingId, leadId, scheduledAt } of access.candidates) {
      const meeting = await ctx.db.get("meetings", meetingId);
      if (!meeting) continue;
      statuses[meetingId] = meeting.status;
      if (scheduledAt < row.recordingStartAt - OVERLAP_BEFORE_MS || scheduledAt > endAt) continue;
      if (await recorded(ctx, meetingId)) {
        taken.push(meetingId);
        continue;
      }
      if (mayHaveHappened(meeting.status))
        booked.push({ meetingId, leadId, label: meeting.leadName ?? "Sales call", scheduledAt });
    }
    for (const call of access.calls) {
      if (statuses[call.meetingId]) continue;
      const meeting = await ctx.db.get("meetings", call.meetingId);
      if (meeting && meeting.tenantId === row.tenantId) statuses[call.meetingId] = meeting.status;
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
      rejected: row.rejectedMeetingIds ?? [],
      overlap: ruleOn(await ctx.db.get("tenants", row.tenantId), "overlap"),
      around: around.meetings,
      booked,
      statuses,
      recorded: taken,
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
const conflict = v.union(
  // The booking already has another recording.
  v.literal("taken"),
  // A person took this booking off the recording before.
  v.literal("refused"),
  // Someone else may be on the recording too.
  v.literal("several"),
  // The caller's name isn't the booked name.
  v.literal("other_name"),
  // Another booking of the recorder's at that time was canceled or missed.
  v.literal("other_booking"),
);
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
  // A guest on no call whose name is like that of someone booked while it ran:
  // a suggestion to add their booking as a call. Nothing is added without a press.
  splitHints: v.array(
    v.object({ speaker: v.string(), meetingId: v.id("meetings"), label: v.string(), scheduledAt: v.number() }),
  ),
  // The bookings it could be, likeliest first. Once calls are linked, only
  // when its transcript is gone: then they are its calls.
  choices: v.array(
    v.object({
      ...booking.fields,
      // The person the booking was with when this was read, so a confirm can check it still is.
      leadId: v.optional(v.id("leads")),
      // It already has another recording.
      taken: v.boolean(),
      likeness: v.union(v.literal("same"), v.literal("part"), v.null()),
      // Someone else is on it too, so the whole recording isn't known to be this meeting's.
      severalCalls: v.boolean(),
      // The reason is a guest nothing ties to this booking: "One call with several people?".
      secondGuest: v.boolean(),
    }),
  ),
  // The recorder's one booking in the booking window, beside who is on the call.
  confirm: v.optional(
    v.object({
      ...booking.fields,
      leadId: v.id("leads"),
      // The guest who spoke most, as the transcript names them.
      caller: v.optional(v.object({ name: v.string(), words: v.number(), firstMs: v.number() })),
      // Every guest who spoke, the caller included.
      guests: v.number(),
      secondGuest: v.boolean(),
      conflicts: v.array(conflict),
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
  const endAt = a.recordingStartAt + a.durationMs;
  // Everyone booked around the recording, with the status each booking has now.
  const candidates: Candidate<Id<"meetings">, Id<"leads">>[] = a.candidates.map((c) => ({
    ...c,
    status: f.statuses[c.meetingId],
  }));

  // Who each speaker is, among everyone booked around the recording.
  const leads = leadsOf(candidates);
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
  const onCall = new Set(a.calls.map((call) => call.meetingId));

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

  // A guest the linked calls don't account for, whose label is like someone
  // booked while it ran. Exact anchors stay exact: this is only a suggestion.
  const splitHints: DeskEvidence["splitHints"] = [];
  if (calls.length > 0) {
    const eligible = candidates.filter(
      (c) =>
        f.booked.some((b) => b.meetingId === c.meetingId) &&
        !onCall.has(c.meetingId) &&
        !f.rejected.includes(c.meetingId),
    );
    const linkedAnchors = a.calls.flatMap((call) => (call.leadId ? (byLead.get(call.leadId) ?? []) : []));
    for (const hint of splitSuggestions({ speakers, staff, linkedAnchors, candidates: eligible })) {
      if (splitHints.some((h) => h.meetingId === hint.meetingId)) continue;
      const meeting = f.booked.find((b) => b.meetingId === hint.meetingId)!;
      splitHints.push({
        speaker: nameOf(speakers[hint.speakerIndex]),
        meetingId: hint.meetingId,
        label: meeting.label,
        scheduledAt: meeting.scheduledAt,
      });
    }
  }

  // Guests who really spoke: who a recording is with, and whether it is one call.
  const guests = speakers.flatMap((s, at) => (guest[at] && s.words >= REAL_SPEECH_WORDS ? [at] : []));
  const unrecorded = candidates.filter((c) => !f.recorded.includes(c.meetingId));
  /** Whether all of it is known to be one call with this booking's person. */
  const several = (meetingId: Id<"meetings"> | null) =>
    severalOnRecording({
      overlap: f.overlap,
      shared: f.shared,
      recordingStartAt: a.recordingStartAt,
      recordingEndAt: endAt,
      speakers,
      turns,
      staff,
      guests,
      anchorsByLead: byLead,
      linked: (meetingId && candidates.find((c) => c.meetingId === meetingId)) || null,
      others: unrecorded,
      booked: f.booked,
    });

  // Their name first, then Magnus's own suggestions, then whoever was booked nearest.
  const choicesFor = (): DeskEvidence["choices"] => {
    const rank = { same: 0, part: 1, none: 2 };
    const distance = (m: { scheduledAt: number }) => Math.abs(m.scheduledAt - a.recordingStartAt);
    // One press assigns the caller's only booking around then, so a second one must make the list.
    const theirs = ({ meeting, best }: { meeting: Infer<typeof booking>; best: string | null }) =>
      best === "same" && mayHaveHappened(meeting.status) && distance(meeting) <= MANUAL_ASSIGNMENT_WINDOW_MS;
    return f.around
      .map((meeting) => {
        const candidate = a.candidates.find((c) => c.meetingId === meeting.meetingId);
        const person = candidate ?? { names: [meeting.label], emails: [] };
        const like = guests.map((at) => likeness(speakers[at], person));
        const best = like.find((how) => how === "same") ?? like.find((how) => how === "part") ?? null;
        return { meeting, best, leadId: candidate?.leadId };
      })
      .filter(
        ({ meeting, best }) =>
          best !== null || f.suggested.includes(meeting.meetingId) || distance(meeting) <= MANUAL_ASSIGNMENT_WINDOW_MS,
      )
      .sort(
        (x, y) =>
          rank[x.best ?? "none"] - rank[y.best ?? "none"] ||
          Number(theirs(y)) - Number(theirs(x)) ||
          Number(!f.suggested.includes(x.meeting.meetingId)) - Number(!f.suggested.includes(y.meeting.meetingId)) ||
          distance(x.meeting) - distance(y.meeting),
      )
      .slice(0, MAX_CHOICES)
      .map(({ meeting, best, leadId }) => {
        const verdict = several(meeting.meetingId);
        return {
          ...meeting,
          ...(leadId ? { leadId } : {}),
          taken: false,
          likeness: best,
          severalCalls: verdict.several,
          secondGuest: verdict.secondGuest,
        };
      });
  };

  // With its transcript gone, a recording of several calls can only go whole
  // on one of them, which a person says after seeing the question.
  const callChoices = (): DeskEvidence["choices"] =>
    a.calls.flatMap((call) => {
      const status = f.statuses[call.meetingId];
      return status
        ? [
            {
              meetingId: call.meetingId,
              label: call.label,
              scheduledAt: call.scheduledAt,
              status,
              ...(call.leadId ? { leadId: call.leadId } : {}),
              taken: false,
              likeness: null,
              severalCalls: true,
              secondGuest: false,
            },
          ]
        : [];
    });

  // The recorder's one booking at that time, for a person to confirm. Time
  // alone never places a recording: this only lays both sides out.
  const confirmFor = (): DeskEvidence["confirm"] => {
    if (calls.length > 0 || f.shared) return undefined;
    const inWindow = candidates.filter(
      (c) =>
        c.scheduledAt >= a.recordingStartAt - BOOKING_WINDOW_MS.before &&
        c.scheduledAt <= a.recordingStartAt + BOOKING_WINDOW_MS.after,
    );
    const live = inWindow.filter((c) => mayHaveHappened(c.status));
    if (live.length !== 1) return undefined;
    const [target] = live;
    const status = target.status!;
    const talkers = speakers.flatMap((s, at) => (guest[at] && staffKind(s, staff) === null && s.words > 0 ? [at] : []));
    const loudest = [...talkers].sort((x, y) => speakers[y].words - speakers[x].words)[0];
    const verdict = several(target.meetingId);
    const caller = loudest === undefined ? undefined : speakers[loudest];
    const sameName =
      caller !== undefined &&
      target.names.some((name) => nameRelation(caller.name, name) !== null || resembles(caller.name, name));
    const conflicts: Infer<typeof conflict>[] = [];
    if (f.recorded.includes(target.meetingId)) conflicts.push("taken");
    if (f.rejected.includes(target.meetingId)) conflicts.push("refused");
    if (verdict.several) conflicts.push("several");
    if (caller && nameTokens(caller.name).length > 0 && !sameName) conflicts.push("other_name");
    if (inWindow.length > live.length) conflicts.push("other_booking");
    return {
      meetingId: target.meetingId,
      label: f.around.find((m) => m.meetingId === target.meetingId)?.label ?? target.names[0] ?? "Sales call",
      scheduledAt: target.scheduledAt,
      status,
      leadId: target.leadId,
      ...(caller ? { caller: { name: nameOf(caller), words: caller.words, firstMs: caller.firstMs } } : {}),
      guests: talkers.length,
      secondGuest: verdict.secondGuest,
      conflicts,
    };
  };

  const confirm = confirmFor();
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
      scheduledAt >= a.recordingStartAt && !onCall.has(meetingId) ? [{ meetingId, label: name, scheduledAt }] : [],
    ),
    splitHints,
    choices: calls.length ? (lines.length ? [] : callChoices()) : choicesFor(),
    ...(confirm ? { confirm } : {}),
    severalCalls: several(null).several,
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
    const ids = [...found.choices.map((c) => c.meetingId), ...(found.confirm ? [found.confirm.meetingId] : [])];
    const taken = new Set<Id<"meetings">>(await ctx.runQuery(internal.fathom.desk.withRecording, { meetingIds: ids }));
    const confirm = found.confirm;
    return {
      ...found,
      // A recording's own calls are its parts: they don't count as another recording.
      choices: found.choices.map((c) => ({ ...c, taken: found.calls.length === 0 && taken.has(c.meetingId) })),
      ...(confirm && taken.has(confirm.meetingId) && !confirm.conflicts.includes("taken")
        ? { confirm: { ...confirm, conflicts: ["taken" as const, ...confirm.conflicts] } }
        : {}),
    };
  },
});

/**
 * Puts back a decision about a whole recording, as it was before. A recording
 * of several calls that was set aside as not a sales call gets its calls back
 * as waiting calls: their times are checked again.
 */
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
    if (actor.role === "closer" && (await onAnothersBooking(ctx, row)))
      throw rejectRequest("fathom.recording_forbidden", ANOTHERS_BOOKING);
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
    const now = Date.now();
    for (const meetingId of from.partMeetingIds ?? []) {
      const meeting = await ctx.db.get("meetings", meetingId);
      // Only a meeting of the closer who recorded it, still without a recording.
      if (!meeting || meeting.tenantId !== row.tenantId || meeting.assignedCloserId !== row.recordedByUserId) continue;
      if (await recorded(ctx, meetingId)) continue;
      const source = await ctx.db.get("callRecordings", row._id);
      if (source) await addWaitingPart(ctx, source, { meetingId, userId: actor.userId }, now);
    }
    return null;
  },
});
