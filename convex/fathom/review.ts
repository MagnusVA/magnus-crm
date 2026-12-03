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
  type QueryCtx,
} from "../_generated/server";
import { onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import { rejectRequest } from "../lib/observability/errors";
import { log } from "../lib/observability/log";
import { PERMISSIONS } from "../lib/permissions";
import { requireTenantUser } from "../requireTenantUser";
import { requireTenantUserFromAction } from "../requireTenantUserFromAction";
import { staffKind, summarizeSpeakers, type Staff } from "./evidence";
import { candidateFor, staffFor } from "./ingest";
import { purgeInsightsWithTranscript } from "./maintenance";
import { isPart, partReady, partsOf, replaceParts, requestSplit, splitEpoch } from "./parts";
import { anchorsFor } from "./segments";
import { sliceLines } from "./split";
import type { TranscriptLine } from "./validators";

/**
 * A person's side of a shared recording: the recordings waiting for someone,
 * what the dialog needs to check where each call starts and ends, and saving
 * that. Only the closer who recorded it and the tenant's admins get in: the
 * source transcript holds every prospect on it.
 */
const ROLES = ["closer", "tenant_admin", "tenant_master"] as const;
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
    kind: row.matchStatus === "unmatched" ? "unmatched" : "split",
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

type Access = {
  tenantId: Id<"tenants">;
  actorUserId: Id<"users">;
  recordingId: Id<"callRecordings">;
  storageId: Id<"_storage"> | null;
  partsRevision: number;
  recordingStartAt: number;
  durationMs: number;
  recorderDisplayName?: string;
  staff: Staff;
  calls: (typeof callView.type & { names: string[]; emails: string[] })[];
  shadow: { meetingId: Id<"meetings">; startLine: number; endLineExclusive: number }[];
};

/** Lets in the closer who recorded it, or an admin of its tenant. */
export const access = internalQuery({
  args: { recordingId: v.id("callRecordings") },
  returns: v.any(),
  handler: async (ctx, args): Promise<Access> => {
    const actor = await requireTenantUser(ctx, [...ROLES]);
    const row = await ctx.db.get("callRecordings", args.recordingId);
    const mine = row && row.tenantId === actor.tenantId && (actor.role !== "closer" || row.recordedByUserId === actor.userId);
    if (!row || !mine || isPart(row) || !row.recordedByUserId)
      throw rejectRequest("fathom.recording_forbidden", "You cannot open this recording.");
    const recorder = await ctx.db.get("users", row.recordedByUserId);
    if (!recorder) throw rejectRequest("fathom.recording_forbidden", "You cannot open this recording.");
    const item = await toQueueItem(ctx, row);
    const calls: Access["calls"] = [];
    for (const call of item.calls) {
      const meeting = await ctx.db.get("meetings", call.meetingId);
      const candidate = meeting ? await candidateFor(ctx, meeting) : null;
      calls.push({ ...call, names: candidate?.names ?? [], emails: candidate?.emails ?? [] });
    }
    const job = await ctx.db
      .query("fathomSplitJobs")
      .withIndex("by_recordingId_and_partsRevision", (q) =>
        q.eq("recordingId", row._id).eq("partsRevision", row.partsRevision ?? 0),
      )
      .first();
    const expired = (row.transcriptExpiresAt ?? row.recordingStartAt + 90 * 86_400_000) <= Date.now();
    return {
      tenantId: row.tenantId,
      actorUserId: actor.userId,
      recordingId: row._id,
      storageId: expired ? null : (row.transcriptStorageId ?? null),
      partsRevision: row.partsRevision ?? 0,
      recordingStartAt: row.recordingStartAt,
      durationMs: Math.max(0, row.recordingEndAt - row.recordingStartAt),
      recorderDisplayName: row.recorderDisplayName,
      staff: await staffFor(ctx, recorder),
      calls,
      shadow: job?.status === "agreed" ? (job.result ?? []) : [],
    };
  },
});

const storedLines = z.array(
  z.object({ speaker: z.string(), email: z.string().optional(), timestamp: z.string(), text: z.string() }),
);
const lineMs = (timestamp: string) =>
  timestamp.split(":").reduce((n, part) => n * 60 + Number(part), 0) * 1000;

async function sourceLines(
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
    durationMs: v.number(),
    speakers: v.array(
      v.object({
        name: v.string(),
        staff: v.boolean(),
        firstMs: v.number(),
        lastMs: v.number(),
        words: v.number(),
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
    const staff: Staff = {
      ...a.staff,
      recorderNames: [...a.staff.recorderNames, ...(a.recorderDisplayName ? [a.recorderDisplayName] : [])],
    };
    const { speakers, turns } = summarizeSpeakers(lines.map((l) => ({ ...l, atMs: lineMs(l.timestamp) })));
    const anchors = anchorsFor(
      speakers,
      staff,
      a.calls.map((c) => ({ part: c.meetingId, names: c.names, emails: c.emails })),
    );
    const at = (line: number) => (line < turns.length ? turns[line].atMs : a.durationMs);
    return {
      partsRevision: a.partsRevision,
      durationMs: a.durationMs,
      speakers: speakers
        .filter((s) => s.words > 0)
        .map((s) => ({
          name: s.name,
          staff: staffKind(s, staff) !== null,
          firstMs: s.firstMs,
          lastMs: s.lastMs,
          words: s.words,
        })),
      calls: a.calls.map((call): DetailCall => {
        const base = { meetingId: call.meetingId, label: call.label, scheduledAt: call.scheduledAt, state: call.state };
        if (call.startMs !== undefined && call.endMs !== undefined)
          return { ...base, startMs: call.startMs, endMs: call.endMs, proposedBy: "saved" as const };
        const agreed = a.shadow.find((r) => r.meetingId === call.meetingId);
        if (agreed)
          return { ...base, startMs: at(agreed.startLine), endMs: at(agreed.endLineExclusive), proposedBy: "models" as const };
        const own = anchors.find((p) => p.part === call.meetingId)?.anchors ?? [];
        if (own.length === 0) return { ...base, proposedBy: "none" as const };
        return {
          ...base,
          startMs: Math.min(...own.map((i) => speakers[i].firstMs)),
          endMs: Math.max(...own.map((i) => speakers[i].lastMs)),
          proposedBy: "speaker" as const,
        };
      }),
    };
  },
});

/** The first and last lines of a range, so a person can see a cut is in the right place. */
export const preview = action({
  args: { recordingId: v.id("callRecordings"), startMs: v.number(), endMs: v.number() },
  returns: v.object({
    first: v.array(v.object({ at: v.string(), speaker: v.string(), text: v.string() })),
    last: v.array(v.object({ at: v.string(), speaker: v.string(), text: v.string() })),
    lineCount: v.number(),
  }),
  handler: async (ctx, args) => {
    await requireTenantUserFromAction(ctx, [...ROLES]);
    const a: Access = await ctx.runQuery(internal.fathom.review.access, { recordingId: args.recordingId });
    const lines = await sourceLines(ctx, a);
    const range = lineRange(lines, args.startMs, args.endMs);
    const inside = lines.slice(range.startLine, range.endLineExclusive);
    const show = (line: TranscriptLine) => ({ at: line.timestamp, speaker: line.speaker, text: line.text.slice(0, 240) });
    return {
      first: inside.slice(0, PREVIEW_LINES).map(show),
      last: inside.length > PREVIEW_LINES ? inside.slice(-PREVIEW_LINES).map(show) : [],
      lineCount: inside.length,
    };
  },
});

/** The lines from the first at or after `startMs` to the last at or before `endMs`. */
function lineRange(lines: TranscriptLine[], startMs: number, endMs: number) {
  let startLine = lines.findIndex((l) => lineMs(l.timestamp) >= startMs);
  if (startLine < 0) startLine = lines.length;
  let endLineExclusive = lines.findIndex((l) => lineMs(l.timestamp) > endMs);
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
    calls: v.array(v.object({ meetingId: v.id("meetings"), startMs: v.number(), endMs: v.number() })),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireTenantUserFromAction(ctx, [...ROLES]);
    if (args.calls.length > MAX_CALLS)
      throw rejectRequest("fathom.split_invalid", `A recording can be split into at most ${MAX_CALLS} calls.`);
    const a: Access = await ctx.runQuery(internal.fathom.review.access, { recordingId: args.recordingId });
    if (a.partsRevision !== args.expectedRevision)
      throw rejectRequest("fathom.split_stale", "This recording changed since you opened it. Close this and open it again.");
    const lines = await sourceLines(ctx, a);
    const stored: Id<"_storage">[] = [];
    let outcome: string;
    try {
      const parts = [];
      for (const call of args.calls) {
        const range = lineRange(lines, call.startMs, call.endMs);
        if (range.endLineExclusive <= range.startLine)
          throw rejectRequest("fathom.split_invalid", "One of the calls has no lines between its start and end.");
        const storageId = await ctx.storage.store(
          new Blob([JSON.stringify(sliceLines(lines, range.startLine, range.endLineExclusive))], {
            type: "application/json",
          }),
        );
        stored.push(storageId);
        parts.push({
          meetingId: call.meetingId,
          ...range,
          startMs: lineMs(lines[range.startLine].timestamp),
          endMs:
            range.endLineExclusive < lines.length
              ? lineMs(lines[range.endLineExclusive].timestamp)
              : Math.max(a.durationMs, lineMs(lines[lines.length - 1].timestamp)),
          storageId,
          lineCount: range.endLineExclusive - range.startLine,
        });
      }
      outcome = await ctx.runMutation(internal.fathom.review.applySplit, {
        recordingId: args.recordingId,
        expectedRevision: args.expectedRevision,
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
    parts: v.array(
      v.object({
        meetingId: v.id("meetings"),
        startLine: v.number(),
        endLineExclusive: v.number(),
        startMs: v.number(),
        endMs: v.number(),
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
    for (const part of args.parts) {
      const meeting = await ctx.db.get("meetings", part.meetingId);
      // Every call goes to a meeting of the closer who recorded it.
      if (!meeting || meeting.tenantId !== row.tenantId || meeting.assignedCloserId !== row.recordedByUserId)
        throw rejectRequest("fathom.meeting_forbidden", "One of these meetings isn't this closer's.");
    }
    const outcome = await replaceParts(
      ctx,
      { sourceId: row._id, expectedRevision: args.expectedRevision, userId: actor.userId, parts: args.parts },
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

/** How shared recordings are split, and what the trial run found. Admins only. */
export const splitSettings = query({
  args: {},
  returns: v.object({
    mode: v.union(v.literal("manual"), v.literal("shadow"), v.literal("auto")),
    waiting: v.number(),
    trial: v.object({ agreed: v.number(), disagreed: v.number(), failed: v.number(), spentUsd: v.number() }),
  }),
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const tenant = await ctx.db.get("tenants", actor.tenantId);
    const since = Date.now() - 30 * 86_400_000;
    const jobs = await ctx.db
      .query("fathomSplitJobs")
      .withIndex("by_tenantId_and_createdAt", (q) => q.eq("tenantId", actor.tenantId).gte("createdAt", since))
      .take(500);
    const count = (status: string) => jobs.filter((j) => j.status === status).length;
    return {
      mode: tenant?.fathomSplit?.mode ?? "manual",
      waiting: count("queued") + count("running"),
      trial: {
        agreed: count("agreed"),
        disagreed: count("disagreed"),
        failed: count("failed"),
        spentUsd: jobs.reduce((n, j) => n + j.spentMicroUsd, 0) / 1_000_000,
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
  args: { mode: v.union(v.literal("manual"), v.literal("shadow"), v.literal("auto")) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const tenant = await ctx.db.get("tenants", actor.tenantId);
    if (!tenant) return null;
    const previous = tenant.fathomSplit?.mode ?? "manual";
    if (previous === args.mode) return null;
    const leavingAuto = previous === "auto";
    await ctx.db.patch("tenants", tenant._id, {
      fathomSplit: {
        mode: args.mode,
        epoch: splitEpoch(tenant) + (leavingAuto ? 1 : 0),
        changedAt: Date.now(),
        changedByUserId: actor.userId,
      },
    });
    if (leavingAuto)
      await ctx.scheduler.runAfter(0, internal.fathom.review.revokeConsensus, { tenantId: tenant._id });
    else await ctx.scheduler.runAfter(0, internal.fathom.review.requestWaiting, { tenantId: tenant._id });
    log.info("fathom.split.mode_changed", { tenantId: tenant._id, from: previous, to: args.mode });
    return null;
  },
});

/** Takes every automatic split from an older epoch off its meeting, a page at a time. */
export const revokeConsensus = internalMutation({
  args: { tenantId: v.id("tenants") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const tenant = await ctx.db.get("tenants", args.tenantId);
    const epoch = splitEpoch(tenant);
    const parts = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_slice_verifiedBy", (q) =>
        q.eq("tenantId", args.tenantId).eq("slice.verifiedBy", "consensus"),
      )
      .take(100);
    const old = parts.filter((part) => part.slice?.epoch !== epoch || tenant?.fathomSplit?.mode !== "auto").slice(0, 20);
    const now = Date.now();
    const sources = new Set<Id<"callRecordings">>();
    for (const part of old) {
      // The part keeps its meeting and goes back to waiting; its lines and what was read from them go.
      await onRecordingUnmatchedForInsights(ctx, { recordingId: part._id });
      if (part.transcriptStorageId) await ctx.storage.delete(part.transcriptStorageId);
      await ctx.db.patch("callRecordings", part._id, {
        transcriptStorageId: undefined,
        transcriptLineCount: undefined,
        transcriptExpiresAt: undefined,
        slice: undefined,
      });
      await purgeInsightsWithTranscript(ctx, part._id);
      if (part.sourceRecordingId) sources.add(part.sourceRecordingId);
    }
    for (const sourceId of sources) {
      const source = await ctx.db.get("callRecordings", sourceId);
      if (!source) continue;
      await ctx.db.patch("callRecordings", sourceId, { partsRevision: (source.partsRevision ?? 0) + 1 });
      await requestSplit(ctx, sourceId, now);
    }
    if (old.length === 20)
      await ctx.scheduler.runAfter(0, internal.fathom.review.revokeConsensus, args);
    return null;
  },
});

/** After a mode change, asks again for every split still waiting, so the new mode applies to it. */
export const requestWaiting = internalMutation({
  args: { tenantId: v.id("tenants"), cursor: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_matchStatus_and_createdAt", (q) =>
        q.eq("tenantId", args.tenantId).eq("matchStatus", "matched").lt("createdAt", args.cursor ?? Date.now() + 1),
      )
      .order("desc")
      .take(100);
    const now = Date.now();
    for (const row of rows)
      if (!isPart(row) && row.scope === "shared" && row.createdAt > now - 90 * 86_400_000)
        await requestSplit(ctx, row._id, now);
    const last = rows[rows.length - 1];
    if (rows.length === 100 && last.createdAt > now - 90 * 86_400_000)
      await ctx.scheduler.runAfter(0, internal.fathom.review.requestWaiting, {
        tenantId: args.tenantId,
        cursor: last.createdAt,
      });
    return null;
  },
});
