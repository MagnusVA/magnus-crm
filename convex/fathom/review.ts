import { v } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { rejectRequest } from "../lib/observability/errors";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { log } from "../lib/observability/log";
import { PERMISSIONS } from "../lib/permissions";
import { requireTenantUser } from "../requireTenantUser";
import { requireTenantUserFromAction } from "../requireTenantUserFromAction";
import {
  leadsOf,
  staffForRecording,
  staffKind,
  speakerKey,
  summarizeSpeakers,
  type Candidate,
  type Speaker,
  type Staff,
} from "./evidence";
import { candidateFor, loadMatchContext } from "./ingest";
import {
  ANOTHERS_BOOKING,
  isPart,
  onAnothersBooking,
  partReady,
  partsOf,
  replaceParts,
  requestSplit,
  resetPart,
  splitEpoch,
} from "./parts";
import { anchorsFor } from "./segments";
import { sliceLines } from "./split";
import type { TranscriptLine } from "./validators";

/**
 * A person's side of a shared recording: the recordings waiting for someone,
 * what the dialog needs to check where each call starts and ends, and saving
 * that. Only the closer who recorded it and the tenant's admins get in: the
 * source transcript holds every prospect on it.
 */
export const ROLES = ["closer", "tenant_admin", "tenant_master"] as const;
const ADMIN_ROLES = [...PERMISSIONS["settings:manage"]];
const MAX_CALLS = 8;
const PREVIEW_LINES = 4;

const callView = v.object({
  partId: v.id("callRecordings"),
  meetingId: v.id("meetings"),
  label: v.string(),
  scheduledAt: v.number(),
  state: v.union(v.literal("waiting"), v.literal("ready")),
  startMs: v.optional(v.number()),
  endMs: v.optional(v.number()),
});
const meetingChoice = v.object({
  meetingId: v.id("meetings"),
  label: v.string(),
  scheduledAt: v.number(),
});
const queueItem = v.object({
  recordingId: v.id("callRecordings"),
  title: v.string(),
  recordedAt: v.number(),
  minutes: v.number(),
  recordedByUserId: v.optional(v.id("users")),
  // "split": its calls need their start and end checked. "unmatched": no meeting yet.
  kind: v.union(v.literal("split"), v.literal("unmatched")),
  reason: v.optional(v.string()),
  partsRevision: v.number(),
  calls: v.array(callView),
  suggestions: v.array(meetingChoice),
});

async function meetingChoices(ctx: QueryCtx, tenantId: Id<"tenants">, ids: Id<"meetings">[]) {
  const out: (typeof meetingChoice.type)[] = [];
  for (const id of ids) {
    const meeting = await ctx.db.get("meetings", id);
    if (meeting && meeting.tenantId === tenantId)
      out.push({ meetingId: id, label: meeting.leadName ?? "Sales call", scheduledAt: meeting.scheduledAt });
  }
  return out;
}

async function toQueueItem(ctx: QueryCtx, row: Doc<"callRecordings">): Promise<typeof queueItem.type> {
  const parts = await partsOf(ctx, row._id);
  const calls: (typeof callView.type)[] = [];
  for (const part of parts) {
    const meeting = await ctx.db.get("meetings", part.meetingId!);
    calls.push({
      partId: part._id,
      meetingId: part.meetingId!,
      label: meeting?.leadName ?? "Sales call",
      scheduledAt: meeting?.scheduledAt ?? part.recordingStartAt,
      state: partReady(part) ? "ready" : "waiting",
      ...(part.slice ? { startMs: part.slice.startMs, endMs: part.slice.endMs } : {}),
    });
  }
  return {
    recordingId: row._id,
    title: row.title,
    recordedAt: row.recordingStartAt,
    minutes: Math.max(0, (row.recordingEndAt - row.recordingStartAt) / 60_000),
    recordedByUserId: row.recordedByUserId,
    // A recording known to hold several calls is split, never assigned whole from the list.
    kind: row.matchStatus === "unmatched" && row.scope !== "shared" ? "unmatched" : "split",
    reason: row.reviewReason,
    partsRevision: row.partsRevision ?? 0,
    calls: calls.sort((a, b) => (a.startMs ?? a.scheduledAt) - (b.startMs ?? b.scheduledAt)),
    suggestions: await meetingChoices(ctx, row.tenantId, row.suggestedMeetingIds ?? []),
  };
}

/** The recordings waiting for a person: a closer's own, or one closer's for an admin. */
export const queue = query({
  args: { userId: v.optional(v.id("users")) },
  returns: v.object({ recordings: v.array(queueItem), capped: v.boolean() }),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [...ROLES]);
    const userId = actor.role === "closer" ? actor.userId : (args.userId ?? actor.userId);
    const split = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_recordedByUserId_and_reviewState", (q) =>
        q.eq("tenantId", actor.tenantId).eq("recordedByUserId", userId).eq("reviewState", "needs_review"),
      )
      .order("desc")
      .take(26);
    const unmatched = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_recordedByUserId_and_matchStatus", (q) =>
        q.eq("tenantId", actor.tenantId).eq("recordedByUserId", userId).eq("matchStatus", "unmatched"),
      )
      .order("desc")
      .take(26);
    const rows = [...split.slice(0, 25), ...unmatched.slice(0, 25).filter((u) => !split.some((s) => s._id === u._id))];
    const recordings: (typeof queueItem.type)[] = [];
    for (const row of rows) recordings.push(await toQueueItem(ctx, row));
    return {
      recordings: recordings.sort((a, b) => b.recordedAt - a.recordedAt),
      capped: split.length > 25 || unmatched.length > 25,
    };
  },
});

export type Access = {
  tenantId: Id<"tenants">;
  actorUserId: Id<"users">;
  recordingId: Id<"callRecordings">;
  storageId: Id<"_storage"> | null;
  partsRevision: number;
  recordingStartAt: number;
  durationMs: number;
  recorderDisplayName?: string;
  recordedByEmail: string;
  staff: Staff;
  /** Everyone booked around the recording, for telling who a speaker is. */
  candidates: Candidate<Id<"meetings">, Id<"leads">>[];
  calls: (typeof callView.type & {
    leadId: Id<"leads"> | null;
    startLine?: number;
    endLineExclusive?: number;
    omitLines?: number[];
  })[];
  shadow: { meetingId: Id<"meetings">; startLine: number; endLineExclusive: number; omitLines?: number[] }[];
  /**
   * Changes whenever what the dialog would show changes: the parts, a trial
   * answer arriving, or a call's meeting going to another person in a merge.
   */
  reviewToken: string;
  /** The parts and trial-answer half of `reviewToken`, which `applySplit` checks again. */
  jobToken: string;
};

/** Lets in the closer who recorded it, or an admin of its tenant. */
export const access = internalQuery({
  args: { recordingId: v.id("callRecordings") },
  returns: v.any(),
  handler: async (ctx, args): Promise<Access> => (await loadAccess(ctx, args.recordingId)).access,
});

/** What a dialog or the Recordings desk may read of a recording, with its row. Throws for anyone else. */
export async function loadAccess(
  ctx: QueryCtx,
  recordingId: Id<"callRecordings">,
): Promise<{ row: Doc<"callRecordings">; access: Access }> {
  const actor = await requireTenantUser(ctx, [...ROLES]);
  const row = await ctx.db.get("callRecordings", recordingId);
  const mine = row && row.tenantId === actor.tenantId && (actor.role !== "closer" || row.recordedByUserId === actor.userId);
  if (!row || !mine || isPart(row) || !row.recordedByUserId)
    throw rejectRequest("fathom.recording_forbidden", "You cannot open this recording.");
  const recorder = await ctx.db.get("users", row.recordedByUserId);
  if (!recorder) throw rejectRequest("fathom.recording_forbidden", "You cannot open this recording.");
  const item = await toQueueItem(ctx, row);
  const match = await loadMatchContext(ctx, {
    tenantId: row.tenantId,
    userId: recorder._id,
    recordingStartAt: row.recordingStartAt,
    recordingEndAt: row.recordingEndAt,
  });
  const candidates = match && !match.overflow ? [...match.candidates] : [];
  const calls: Access["calls"] = [];
  for (const call of item.calls) {
    // An admin placed this call on another closer's booking: that booking is
    // never in the recorder's own calendar, so its person is read here.
    if (!candidates.some((c) => c.meetingId === call.meetingId)) {
      const meeting = await ctx.db.get("meetings", call.meetingId);
      const other =
        meeting && meeting.tenantId === row.tenantId && meeting.assignedCloserId !== recorder._id
          ? await candidateFor(ctx, meeting)
          : null;
      if (other) candidates.push(other);
    }
    const part = await ctx.db.get("callRecordings", call.partId);
    calls.push({
      ...call,
      leadId: candidates.find((c) => c.meetingId === call.meetingId)?.leadId ?? null,
      ...(part?.slice
        ? {
            startLine: part.slice.startLine,
            endLineExclusive: part.slice.endLineExclusive,
            omitLines: part.slice.omitLines,
          }
        : {}),
    });
  }
  const { job, token } = await reviewTokenOf(ctx, row);
  const expired = (row.transcriptExpiresAt ?? row.recordingStartAt + 90 * 86_400_000) <= Date.now();
  const access: Access = {
    tenantId: row.tenantId,
    actorUserId: actor.userId,
    recordingId: row._id,
    storageId: expired ? null : (row.transcriptStorageId ?? null),
    partsRevision: row.partsRevision ?? 0,
    recordingStartAt: row.recordingStartAt,
    durationMs: Math.max(0, row.recordingEndAt - row.recordingStartAt),
    recorderDisplayName: row.recorderDisplayName,
    recordedByEmail: row.recordedByEmail,
    staff: match?.staff ?? { recorderEmail: recorder.email, recorderNames: [], users: [] },
    candidates,
    calls,
    shadow: job?.status === "agreed" ? (job.result ?? []) : [],
    // Who each call is with: a merge that gives a call's meeting to another
    // person since the dialog opened makes the save stale.
    reviewToken: `${token}|${calls.map((call) => `${call.meetingId}:${call.leadId ?? "-"}`).join(",")}`,
    jobToken: token,
  };
  return { row, access };
}

/** Names what a dialog showed: the state of the recording's calls, and the trial answer on record for them. */
export async function reviewTokenOf(ctx: QueryCtx | MutationCtx, row: Doc<"callRecordings">) {
  // The newest answer for this state of the recording: an older job from another mode may sit before it.
  const jobs = await ctx.db
    .query("fathomSplitJobs")
    .withIndex("by_recordingId_and_partsRevision", (q) =>
      q.eq("recordingId", row._id).eq("partsRevision", row.partsRevision ?? 0),
    )
    .order("desc")
    .take(10);
  const job = jobs.find((j) => j.status === "agreed");
  return { job, token: `${row.partsRevision ?? 0}:${job?._id ?? "-"}` };
}

const staleDialog = () =>
  rejectRequest("fathom.split_stale", "This recording changed since you opened it. Close this and open it again.");

const storedLines = z.array(
  z.object({ speaker: z.string(), email: z.string().optional(), timestamp: z.string(), text: z.string() }),
);
export const lineMs = (timestamp: string) =>
  timestamp.split(":").reduce((n, part) => n * 60 + Number(part), 0) * 1000;

export async function sourceLines(
  ctx: { storage: { get: (id: Id<"_storage">) => Promise<Blob | null> } },
  a: Access,
): Promise<TranscriptLine[]> {
  const blob = a.storageId ? await ctx.storage.get(a.storageId) : null;
  if (!blob) throw rejectRequest("fathom.transcript_gone", "This recording's transcript is no longer kept.");
  return storedLines.parse(JSON.parse(await blob.text()));
}

type DetailCall = {
  meetingId: Id<"meetings">;
  label: string;
  scheduledAt: number;
  state: "waiting" | "ready";
  startMs?: number;
  endMs?: number;
  proposedBy: "saved" | "models" | "speaker" | "none";
};

/**
 * What the dialog shows for a recording: who spoke and when, and for each
 * call the range the models agreed on, else the span its person spoke over.
 */
export const detail = action({
  args: { recordingId: v.id("callRecordings") },
  returns: v.object({
    partsRevision: v.number(),
    // Sent back with preview and save, so both work on what this answer showed.
    reviewToken: v.string(),
    durationMs: v.number(),
    speakers: v.array(
      v.object({
        name: v.string(),
        staff: v.boolean(),
        firstMs: v.number(),
        lastMs: v.number(),
        words: v.number(),
        // Nobody else speaks between their first line and their last.
        alone: v.boolean(),
      }),
    ),
    calls: v.array(
      v.object({
        meetingId: v.id("meetings"),
        label: v.string(),
        scheduledAt: v.number(),
        state: v.union(v.literal("waiting"), v.literal("ready")),
        startMs: v.optional(v.number()),
        endMs: v.optional(v.number()),
        // Where the range came from, so the dialog can say how sure it is.
        proposedBy: v.union(v.literal("saved"), v.literal("models"), v.literal("speaker"), v.literal("none")),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    await requireTenantUserFromAction(ctx, [...ROLES]);
    const a: Access = await ctx.runQuery(internal.fathom.review.access, args);
    const lines = await sourceLines(ctx, a);
    const staff = staffForRecording(a.staff, a);
    const { speakers } = summarizeSpeakers(lines.map((l) => ({ ...l, atMs: lineMs(l.timestamp) })));
    const known = knownRanges(a, lines);
    const spans = speakerSpans(a, lines, speakers, staff);
    const label = speakerLabels(lines);
    return {
      partsRevision: a.partsRevision,
      reviewToken: a.reviewToken,
      durationMs: a.durationMs,
      speakers: speakers
        .map((s, at) => ({
          name: label({ speaker: s.name, email: s.email }),
          staff: staffKind(s, staff) !== null,
          firstMs: s.firstMs,
          lastMs: s.lastMs,
          words: s.words,
          alone: spanAlone(lines, speakers, staff, [at]) !== null,
        }))
        .filter((s) => s.words > 0),
      calls: a.calls.map((call): DetailCall => {
        const base = { meetingId: call.meetingId, label: call.label, scheduledAt: call.scheduledAt, state: call.state };
        const range = known.get(call.meetingId);
        // "Ends at" is the time of the call's own last line.
        if (range)
          return {
            ...base,
            startMs: lineMs(lines[range.startLine].timestamp),
            endMs: lineMs(lines[range.endLineExclusive - 1].timestamp),
            proposedBy: range.by,
          };
        const span = spans.get(call.meetingId);
        return span ? { ...base, ...span, proposedBy: "speaker" as const } : { ...base, proposedBy: "none" as const };
      }),
    };
  },
});

/** The line ranges already on record for a recording's calls: saved by a person, or agreed by the models. */
export function knownRanges(a: Access, lines: TranscriptLine[]) {
  const known = new Map<
    Id<"meetings">,
    { startLine: number; endLineExclusive: number; omitLines?: number[]; by: "saved" | "models" }
  >();
  const valid = (r: { startLine: number; endLineExclusive: number }) =>
    r.startLine >= 0 && r.endLineExclusive <= lines.length && r.startLine < r.endLineExclusive;
  for (const r of a.shadow) if (valid(r)) known.set(r.meetingId, { ...r, by: "models" });
  for (const call of a.calls)
    if (call.startLine !== undefined && call.endLineExclusive !== undefined) {
      const r = { startLine: call.startLine, endLineExclusive: call.endLineExclusive, omitLines: call.omitLines };
      if (valid(r)) known.set(call.meetingId, { ...r, by: "saved" });
    }
  return known;
}

/**
 * When each call's person spoke, for a first guess at its range. No guess
 * when another guest speaks between that person's first and last line: the
 * span would take in someone else's call.
 */
export function speakerSpans(a: Access, lines: TranscriptLine[], speakers: Speaker[], staff: Staff) {
  const anchors = anchorsFor({
    recordingStartAt: a.recordingStartAt,
    speakers,
    staff,
    parts: a.calls.flatMap((c) => (c.leadId ? [{ part: c.meetingId, leadId: c.leadId }] : [])),
    leads: leadsOf(a.candidates),
  });
  const spans = new Map<Id<"meetings">, { startMs: number; endMs: number }>();
  for (const { part, anchors: own } of anchors) {
    const span = spanAlone(lines, speakers, staff, own);
    if (span) spans.set(part, span);
  }
  return spans;
}

/** From these speakers' first line to their last, unless another guest speaks in between. */
export function spanAlone(lines: TranscriptLine[], speakers: Speaker[], staff: Staff, own: number[]) {
  if (own.length === 0) return null;
  const startMs = Math.min(...own.map((i) => speakers[i].firstMs));
  const endMs = Math.max(...own.map((i) => speakers[i].lastMs));
  const intruder = speakers.some(
    (s, i) =>
      !own.includes(i) &&
      s.words > 0 &&
      staffKind(s, staff) !== "recorder" &&
      staffKind(s, staff) !== "email" &&
      lines.some(
        (l) =>
          // The same folding that made these lines one speaker.
          speakerKey(l) === speakerKey({ speaker: s.name, email: s.email }) &&
          l.text.trim() !== "" &&
          // Whole seconds and inclusive, as a save is: a line in the same
          // second as the span's first or last line is inside it.
          second(lineMs(l.timestamp)) >= second(startMs) &&
          second(lineMs(l.timestamp)) <= second(endMs),
      ),
  );
  return intruder ? null : { startMs, endMs };
}

/** The first and last lines of a range, so a person can see a cut is in the right place. */
export const preview = action({
  args: {
    recordingId: v.id("callRecordings"),
    startMs: v.number(),
    endMs: v.number(),
    reviewToken: v.optional(v.string()),
  },
  returns: v.object({
    first: v.array(v.object({ at: v.string(), speaker: v.string(), text: v.string() })),
    last: v.array(v.object({ at: v.string(), speaker: v.string(), text: v.string() })),
    lineCount: v.number(),
    // Everyone who speaks in the range, so a second prospect in the middle shows.
    speakers: v.array(v.object({ name: v.string(), words: v.number() })),
  }),
  handler: async (ctx, args) => {
    await requireTenantUserFromAction(ctx, [...ROLES]);
    const a: Access = await ctx.runQuery(internal.fathom.review.access, { recordingId: args.recordingId });
    if (args.reviewToken !== undefined && args.reviewToken !== a.reviewToken) throw staleDialog();
    const lines = await sourceLines(ctx, a);
    // A range on record, shown at its own times, is previewed exactly as it would be saved.
    const shown = rangeOnRecord(a, lines, args);
    const range = shown ?? lineRange(lines, args.startMs, args.endMs);
    const omit = new Set(shown?.omitLines ?? []);
    const inside = lines.slice(range.startLine, range.endLineExclusive).filter((_, i) => !omit.has(range.startLine + i));
    const label = speakerLabels(lines);
    const show = (line: TranscriptLine) => ({ at: line.timestamp, speaker: label(line), text: line.text.slice(0, 240) });
    const words = new Map<string, number>();
    for (const line of inside)
      words.set(label(line), (words.get(label(line)) ?? 0) + (line.text.trim() ? line.text.trim().split(/\s+/).length : 0));
    return {
      first: inside.slice(0, PREVIEW_LINES).map(show),
      last: inside.length > PREVIEW_LINES ? inside.slice(-PREVIEW_LINES).map(show) : [],
      lineCount: inside.length,
      speakers: [...words].filter(([, n]) => n > 0).map(([name, n]) => ({ name, words: n })),
    };
  },
});

/**
 * What to call each line's speaker on screen: one label per speaker, in the
 * spelling they first appear under. Two people who joined under one name are
 * told apart by their emails; they show as "Alex (1)" and "Alex (2)", in the
 * order they first speak, skipping a number that is somebody's actual name.
 * The emails stay unshown.
 */
export function speakerLabels(lines: TranscriptLine[]) {
  // As the screen shows it: runs of spaces look like one.
  const fold = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
  const spelling = new Map<string, string>();
  const keysByName = new Map<string, string[]>();
  for (const line of lines) {
    const key = speakerKey(line);
    if (spelling.has(key)) continue;
    spelling.set(key, line.speaker);
    keysByName.set(fold(line.speaker), [...(keysByName.get(fold(line.speaker)) ?? []), key]);
  }
  const taken = new Set(keysByName.keys());
  const labels = new Map<string, string>();
  for (const keys of keysByName.values()) {
    let n = 0;
    for (const key of keys) {
      let label = spelling.get(key)!;
      if (keys.length > 1) {
        do label = `${spelling.get(key)!} (${++n})`;
        while (taken.has(fold(label)));
        taken.add(fold(label));
      }
      labels.set(key, label);
    }
  }
  return (line: { speaker: string; email?: string }) => labels.get(speakerKey(line)) ?? line.speaker;
}

/** The range on record that the dialog shows at exactly these times, if any. Preview and save both use it. */
function rangeOnRecord(a: Access, lines: TranscriptLine[], times: { startMs: number; endMs: number }) {
  return [...knownRanges(a, lines).values()].find((r) => sameSeconds(lines, r, times));
}

/** Times in the dialog are whole seconds: true when a range's first and last line fall in those seconds. */
function sameSeconds(
  lines: TranscriptLine[],
  range: { startLine: number; endLineExclusive: number },
  times: { startMs: number; endMs: number },
) {
  return (
    second(lineMs(lines[range.startLine].timestamp)) === second(times.startMs) &&
    second(lineMs(lines[range.endLineExclusive - 1].timestamp)) === second(times.endMs)
  );
}

/** The dialog works in whole seconds: suggestions, preview and save all compare these. */
const second = (ms: number) => Math.floor(ms / 1000);

/** The lines from the first in or after `startMs`'s second to the last in or before `endMs`'s second. */
function lineRange(lines: TranscriptLine[], startMs: number, endMs: number) {
  let startLine = lines.findIndex((l) => second(lineMs(l.timestamp)) >= second(startMs));
  if (startLine < 0) startLine = lines.length;
  let endLineExclusive = lines.findIndex((l) => second(lineMs(l.timestamp)) > second(endMs));
  if (endLineExclusive < 0) endLineExclusive = lines.length;
  return { startLine, endLineExclusive: Math.max(startLine, endLineExclusive) };
}

/**
 * Saves a person's split: each call's meeting and its start and end in the
 * recording. These calls replace whatever the recording had.
 */
export const saveSplit = action({
  args: {
    recordingId: v.id("callRecordings"),
    expectedRevision: v.number(),
    reviewToken: v.optional(v.string()),
    calls: v.array(v.object({ meetingId: v.id("meetings"), startMs: v.number(), endMs: v.number() })),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireTenantUserFromAction(ctx, [...ROLES]);
    if (args.calls.length > MAX_CALLS)
      throw rejectRequest("fathom.split_invalid", `A recording can be split into at most ${MAX_CALLS} calls.`);
    const a: Access = await ctx.runQuery(internal.fathom.review.access, { recordingId: args.recordingId });
    // The parts changed, or a trial answer arrived: the ranges on record aren't the ones this dialog showed.
    if (
      a.partsRevision !== args.expectedRevision ||
      (args.reviewToken !== undefined && args.reviewToken !== a.reviewToken)
    )
      throw staleDialog();
    const lines = await sourceLines(ctx, a);
    const stored: Id<"_storage">[] = [];
    let outcome: string;
    try {
      const parts = [];
      for (const call of args.calls) {
        // Times are whole seconds. A range left at the times it was shown with
        // keeps its exact lines, and the lines left out of it stay out, whichever
        // meeting the person gives it to: the same lookup the preview uses.
        const shown = rangeOnRecord(a, lines, call);
        const range: { startLine: number; endLineExclusive: number; omitLines?: number[] } = shown
          ? { startLine: shown.startLine, endLineExclusive: shown.endLineExclusive, omitLines: shown.omitLines }
          : lineRange(lines, call.startMs, call.endMs);
        if (range.endLineExclusive <= range.startLine)
          throw rejectRequest("fathom.split_invalid", "One of the calls has no lines between its start and end.");
        const storageId = await ctx.storage.store(
          new Blob([JSON.stringify(sliceLines(lines, range.startLine, range.endLineExclusive, range.omitLines))], {
            type: "application/json",
          }),
        );
        stored.push(storageId);
        // The person the dialog showed for this meeting, checked again as the split is saved.
        const leadId =
          a.calls.find((c) => c.meetingId === call.meetingId)?.leadId ??
          a.candidates.find((c) => c.meetingId === call.meetingId)?.leadId;
        parts.push({
          meetingId: call.meetingId,
          ...(leadId ? { leadId } : {}),
          startLine: range.startLine,
          endLineExclusive: range.endLineExclusive,
          ...(range.omitLines?.length ? { omitLines: range.omitLines } : {}),
          startMs: lineMs(lines[range.startLine].timestamp),
          endMs:
            range.endLineExclusive < lines.length
              ? lineMs(lines[range.endLineExclusive].timestamp)
              : Math.max(a.durationMs, lineMs(lines[lines.length - 1].timestamp)),
          storageId,
          lineCount: range.endLineExclusive - range.startLine - (range.omitLines?.length ?? 0),
        });
      }
      outcome = await ctx.runMutation(internal.fathom.review.applySplit, {
        recordingId: args.recordingId,
        expectedRevision: args.expectedRevision,
        // Matched `a.reviewToken` above; the mutation checks its parts and trial-answer half again.
        reviewToken: args.reviewToken === undefined ? undefined : a.jobToken,
        parts,
      });
    } catch (error) {
      for (const id of stored) await ctx.storage.delete(id).catch(() => undefined);
      throw error;
    }
    if (outcome === "saved") return null;
    for (const id of stored) await ctx.storage.delete(id).catch(() => undefined);
    throw outcome === "stale"
      ? rejectRequest("fathom.split_stale", "This recording changed since you opened it. Close this and open it again.")
      : outcome === "meeting_taken"
        ? rejectRequest("fathom.meeting_has_recording", "One of these meetings already has a recording.")
        : rejectRequest("fathom.split_invalid", "The calls overlap, or one is outside the recording.");
  },
});

export const applySplit = internalMutation({
  args: {
    recordingId: v.id("callRecordings"),
    expectedRevision: v.number(),
    reviewToken: v.optional(v.string()),
    parts: v.array(
      v.object({
        meetingId: v.id("meetings"),
        // The meeting's person when the split was read: another one now is a merge since.
        leadId: v.optional(v.id("leads")),
        startLine: v.number(),
        endLineExclusive: v.number(),
        startMs: v.number(),
        endMs: v.number(),
        omitLines: v.optional(v.array(v.number())),
        storageId: v.id("_storage"),
        lineCount: v.number(),
      }),
    ),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [...ROLES]);
    const row = await ctx.db.get("callRecordings", args.recordingId);
    if (
      !row ||
      row.tenantId !== actor.tenantId ||
      (actor.role === "closer" && row.recordedByUserId !== actor.userId)
    )
      throw rejectRequest("fathom.recording_forbidden", "You cannot change this recording.");
    // Saving a split replaces every part, an admin's on another closer's booking included.
    if (actor.role === "closer" && (await onAnothersBooking(ctx, row)))
      throw rejectRequest("fathom.recording_forbidden", ANOTHERS_BOOKING);
    // A trial answer that arrived while the lines were being stored: the dialog never showed it.
    if (args.reviewToken !== undefined && (await reviewTokenOf(ctx, row)).token !== args.reviewToken) return "stale";
    const admin = actor.role !== "closer";
    for (const part of args.parts) {
      const meeting = await ctx.db.get("meetings", part.meetingId);
      // A closer's calls go to their own meetings. An admin may place a call
      // another closer took on that closer's booking; the booking and its
      // closer stay as they are.
      if (
        !meeting ||
        meeting.tenantId !== row.tenantId ||
        (!admin && meeting.assignedCloserId !== row.recordedByUserId)
      )
        throw rejectRequest("fathom.meeting_forbidden", "One of these meetings isn't this closer's.");
      if (part.leadId !== undefined) {
        const deal = await ctx.db.get("opportunities", meeting.opportunityId);
        if (!deal || deal.leadId !== part.leadId) return "stale";
      }
    }
    const outcome = await replaceParts(
      ctx,
      {
        sourceId: row._id,
        expectedRevision: args.expectedRevision,
        userId: actor.userId,
        parts: args.parts.map(({ leadId: _leadId, ...part }) => part),
      },
      Date.now(),
    );
    if (outcome === "saved")
      log.info("fathom.split.saved_by_person", {
        tenantId: row.tenantId,
        recordingId: row._id,
        calls: args.parts.length,
      });
    return outcome;
  },
});

const TRIAL_JOBS = 500;

/** How shared recordings are split, and what the trial run found. Admins only. */
export const splitSettings = query({
  args: {},
  returns: v.object({
    mode: v.union(v.literal("manual"), v.literal("shadow"), v.literal("auto")),
    waiting: v.number(),
    // `partial`: more checks than are counted here, so these are only the newest.
    trial: v.object({
      agreed: v.number(),
      disagreed: v.number(),
      failed: v.number(),
      spentUsd: v.number(),
      partial: v.boolean(),
    }),
  }),
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const tenant = await ctx.db.get("tenants", actor.tenantId);
    const since = Date.now() - 30 * 86_400_000;
    // Stops at 500 rows or before the query's read limits; either way the figures say they are partial.
    const read = await readLiveQueryRows(
      ctx.db
        .query("fathomSplitJobs")
        .withIndex("by_tenantId_and_createdAt", (q) => q.eq("tenantId", actor.tenantId).gte("createdAt", since))
        .order("desc"),
      TRIAL_JOBS,
      createLiveReadState(ctx),
    );
    const jobs = read.rows;
    const count = (status: string) => jobs.filter((j) => j.status === status).length;
    return {
      mode: tenant?.fathomSplit?.mode ?? "manual",
      waiting: count("queued") + count("running"),
      trial: {
        agreed: count("agreed"),
        disagreed: count("disagreed"),
        failed: count("failed"),
        spentUsd: jobs.reduce((n, j) => n + j.spentMicroUsd, 0) / 1_000_000,
        partial: read.capped,
      },
    };
  },
});

/**
 * An admin chooses how shared recordings are split. Leaving "auto" moves to
 * a new epoch at once, so no automatic split is read again, and then takes
 * those splits off their meetings.
 */
export const setSplitMode = mutation({
  args: {
    mode: v.union(v.literal("manual"), v.literal("shadow"), v.literal("auto")),
    // The mode the admin was looking at: what leaving it does was confirmed for that mode only.
    expected: v.optional(v.union(v.literal("manual"), v.literal("shadow"), v.literal("auto"))),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const tenant = await ctx.db.get("tenants", actor.tenantId);
    if (!tenant) return null;
    const previous = tenant.fathomSplit?.mode ?? "manual";
    if (args.expected !== undefined && args.expected !== previous)
      throw rejectRequest(
        "fathom.split_mode_changed",
        "Someone else changed this setting. Check what it says now and choose again.",
      );
    if (previous === args.mode) return null;
    // Splits from the last time it was on must all be off before it goes on again.
    if (args.mode === "auto") {
      const left = await endedConsensus(ctx, tenant._id);
      if (left.found || !left.complete)
        throw rejectRequest(
          "fathom.split_cleanup_running",
          "Automatic splits from the last time this was on are still being taken off their meetings. Try again in a minute.",
        );
    }
    const leavingAuto = previous === "auto";
    await ctx.db.patch("tenants", tenant._id, {
      fathomSplit: {
        mode: args.mode,
        epoch: splitEpoch(tenant) + (leavingAuto ? 1 : 0),
        changedAt: Date.now(),
        changedByUserId: actor.userId,
      },
    });
    // Automatic splits come off first; then every split still waiting is asked
    // for again, so a job queued under the old mode doesn't leave it unseen.
    if (leavingAuto)
      await ctx.scheduler.runAfter(0, internal.fathom.review.revokeConsensus, { tenantId: tenant._id });
    await ctx.scheduler.runAfter(leavingAuto ? 5_000 : 0, internal.fathom.review.requestWaiting, {
      tenantId: tenant._id,
    });
    log.info("fathom.split.mode_changed", { tenantId: tenant._id, from: previous, to: args.mode });
    return null;
  },
});

/** Consensus parts read per page when taking automatic splits off. */
const REVOKE_PAGE = 20;
/** Consensus parts read when asking whether any from an ended epoch is left. */
const ENDED_SCAN = 200;

/**
 * Whether a part still holds an automatic split from an epoch other than the
 * tenant's current one. `complete` is false when there were more consensus
 * parts than one read covers, so `found: false` doesn't settle it.
 */
async function endedConsensus(ctx: QueryCtx | MutationCtx, tenantId: Id<"tenants">) {
  const tenant = await ctx.db.get("tenants", tenantId);
  const epoch = splitEpoch(tenant);
  const rows = await ctx.db
    .query("callRecordings")
    .withIndex("by_tenantId_and_slice_verifiedBy", (q) => q.eq("tenantId", tenantId).eq("slice.verifiedBy", "consensus"))
    .take(ENDED_SCAN + 1);
  return {
    found: rows.slice(0, ENDED_SCAN).some((part) => part.slice?.epoch !== epoch),
    complete: rows.length <= ENDED_SCAN,
  };
}

/** The check `setSplitMode` makes before automatic splits go on again. */
export const endedConsensusLeft = internalQuery({
  args: { tenantId: v.id("tenants") },
  returns: v.object({ found: v.boolean(), complete: v.boolean() }),
  handler: (ctx, args) => endedConsensus(ctx, args.tenantId),
});

/**
 * Takes every automatic split from an older epoch off its meeting, a page at
 * a time, through to the last consensus part.
 */
export const revokeConsensus = internalMutation({
  args: { tenantId: v.id("tenants"), cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const tenant = await ctx.db.get("tenants", args.tenantId);
    const epoch = splitEpoch(tenant);
    const page = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_slice_verifiedBy", (q) =>
        q.eq("tenantId", args.tenantId).eq("slice.verifiedBy", "consensus"),
      )
      .paginate({ cursor: args.cursor ?? null, numItems: REVOKE_PAGE });
    const old = page.page.filter((part) => part.slice?.epoch !== epoch || tenant?.fathomSplit?.mode !== "auto");
    const now = Date.now();
    const sources = new Set<Id<"callRecordings">>();
    for (const part of old) {
      // The meeting keeps a recording, as a new waiting part; the old one's lines and readings go.
      await resetPart(ctx, part, now);
      if (part.sourceRecordingId) sources.add(part.sourceRecordingId);
    }
    for (const sourceId of sources) {
      const source = await ctx.db.get("callRecordings", sourceId);
      if (!source) continue;
      await ctx.db.patch("callRecordings", sourceId, { partsRevision: (source.partsRevision ?? 0) + 1 });
      await requestSplit(ctx, sourceId, now);
    }
    if (!page.isDone)
      await ctx.scheduler.runAfter(0, internal.fathom.review.revokeConsensus, {
        tenantId: args.tenantId,
        cursor: page.continueCursor,
      });
    return null;
  },
});

/** After a mode change, asks again for every split still waiting, so the new mode applies to it. */
export const requestWaiting = internalMutation({
  args: { tenantId: v.id("tenants"), cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const page = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_matchStatus_and_createdAt", (q) =>
        q.eq("tenantId", args.tenantId).eq("matchStatus", "matched").gt("createdAt", now - 90 * 86_400_000),
      )
      .paginate({ cursor: args.cursor ?? null, numItems: 100 });
    for (const row of page.page) if (!isPart(row) && row.scope === "shared") await requestSplit(ctx, row._id, now);
    if (!page.isDone)
      await ctx.scheduler.runAfter(0, internal.fathom.review.requestWaiting, {
        tenantId: args.tenantId,
        cursor: page.continueCursor,
      });
    return null;
  },
});
