import { v } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { log, reportError } from "../lib/observability/log";
import {
  hasSecondCaller,
  leadsOf,
  nameTokens,
  REAL_SPEECH_WORDS,
  staffForRecording,
  staffKind,
  summarizeSpeakers,
  type Candidate,
  type Staff,
} from "./evidence";
import { evidenceFor, loadMatchContext } from "./ingest";
import { applyEvidence, demoteToShared, isPart } from "./parts";
import { decidedByPerson } from "./rules";
import { anchorsFor } from "./segments";
import { FathomRetry } from "./client";
import { grantFetch } from "./tokens";
import { parseTranscript, type TranscriptLine } from "./validators";

/**
 * Recordings stored before the shared-recording rules
 * (docs/plans/fathom-shared-recordings.md).
 *
 * `assessLegacy` looks once at every recording matched as a single call: one
 * whose transcript shows a second caller becomes a source, and what was read
 * from its whole transcript comes off its meeting. `rematch` runs the new
 * matcher over a closer's stored unmatched recordings. Neither touches a
 * recording a person has decided on.
 */
const TRANSCRIPT_DAYS = 90;
const PAGE = 5;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const UNASSESSED_SCAN = 1_000;
const MAX_FETCH_RETRIES = 5;
const MAX_RETRY_WAIT_MS = 10 * 60_000;

const stored = z.array(
  z.object({ speaker: z.string(), email: z.string().optional(), timestamp: z.string(), text: z.string() }),
);
const lineMs = (timestamp: string) =>
  timestamp.split(":").reduce((n, part) => n * 60 + Number(part), 0) * 1000;
const expiry = (row: { transcriptExpiresAt?: number; recordingStartAt: number }) =>
  row.transcriptExpiresAt ?? row.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000;

type LegacyRow = {
  recordingId: Id<"callRecordings">;
  meetingId: Id<"meetings">;
  storageId: Id<"_storage">;
  recordingStartAt: number;
  recorderDisplayName?: string;
  recordedByEmail: string;
  /** Matched by time alone: nothing tied the recording to this meeting's person. */
  byTimeOnly: boolean;
  leadId: Id<"leads"> | null;
  candidates: Candidate<Id<"meetings">, Id<"leads">>[];
  staff: Staff;
};
type LegacyPage = { rows: LegacyRow[]; skipped: Id<"callRecordings">[]; cursor: string | null };

/** The next recordings never assessed, with what the check needs. */
export const legacyPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.any(),
  handler: async (ctx, a): Promise<LegacyPage> => {
    const page = await ctx.db
      .query("callRecordings")
      .withIndex("by_transcriptDeletedAt_and_createdAt", (q) => q.eq("transcriptDeletedAt", undefined))
      .paginate({ cursor: a.cursor, numItems: PAGE });
    const rows: LegacyRow[] = [];
    const skipped: Id<"callRecordings">[] = [];
    const now = Date.now();
    for (const row of page.page) {
      if (row.scope !== undefined || isPart(row) || row.matchStatus !== "matched" || !row.meetingId) continue;
      const match = row.recordedByUserId
        ? await loadMatchContext(ctx, {
            tenantId: row.tenantId,
            userId: row.recordedByUserId,
            recordingStartAt: row.recordingStartAt,
            recordingEndAt: row.recordingEndAt,
          })
        : null;
      // A person's choice stands; a recording with nothing left to read has nothing to split.
      if (decidedByPerson(row) || !row.transcriptStorageId || expiry(row) <= now || !match) {
        skipped.push(row._id);
        continue;
      }
      rows.push({
        recordingId: row._id,
        meetingId: row.meetingId,
        storageId: row.transcriptStorageId,
        recordingStartAt: row.recordingStartAt,
        recorderDisplayName: row.recorderDisplayName,
        recordedByEmail: row.recordedByEmail,
        // A meeting link doesn't name a person either: a closer who takes every
        // call in one room has the same link on all of them.
        byTimeOnly: row.matchMethod === undefined || row.matchMethod === "time_only" || row.matchMethod === "time_url",
        leadId: match.candidates.find((c) => c.meetingId === row.meetingId)?.leadId ?? null,
        candidates: match.candidates,
        staff: match.staff,
      });
    }
    return { rows, skipped, cursor: page.isDone ? null : page.continueCursor };
  },
});

export const settleLegacy = internalMutation({
  args: {
    single: v.array(v.id("callRecordings")),
    shared: v.array(v.object({ recordingId: v.id("callRecordings"), meetingId: v.id("meetings") })),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const now = Date.now();
    for (const id of a.single) {
      const row = await ctx.db.get("callRecordings", id);
      if (row && row.scope === undefined && !isPart(row)) await ctx.db.patch("callRecordings", id, { scope: "single" });
    }
    for (const { recordingId, meetingId } of a.shared) {
      const row = await ctx.db.get("callRecordings", recordingId);
      // Only the recording as it was read: a person may have moved it since.
      if (!row || row.scope !== undefined || row.meetingId !== meetingId || decidedByPerson(row)) continue;
      await demoteToShared(ctx, recordingId, now);
    }
    return null;
  },
});

/**
 * Checks every recording matched as one call. With `dryRun` it writes
 * nothing and only reports what it would do.
 */
export const assessLegacy = internalAction({
  args: {
    dryRun: v.boolean(),
    cursor: v.optional(v.union(v.string(), v.null())),
    totals: v.optional(v.object({ single: v.number(), shared: v.number(), skipped: v.number() })),
  },
  returns: v.object({ single: v.number(), shared: v.number(), skipped: v.number(), done: v.boolean() }),
  handler: async (ctx, a) => {
    const totals = a.totals ?? { single: 0, shared: 0, skipped: 0 };
    const page: LegacyPage = await ctx.runQuery(internal.fathom.recovery.legacyPage, { cursor: a.cursor ?? null });
    const single = [...page.skipped];
    const shared: { recordingId: Id<"callRecordings">; meetingId: Id<"meetings"> }[] = [];
    totals.skipped += page.skipped.length;
    for (const row of page.rows) {
      const blob = await ctx.storage.get(row.storageId);
      const parsed = blob && blob.size <= MAX_SOURCE_BYTES ? stored.safeParse(JSON.parse(await blob.text())) : null;
      if (!parsed?.success) {
        // Nothing readable: nothing a reader could be shown either.
        single.push(row.recordingId);
        totals.skipped++;
        continue;
      }
      const staff = staffForRecording(row.staff, row);
      const { speakers } = summarizeSpeakers(parsed.data.map((l) => ({ ...l, atMs: lineMs(l.timestamp) })));
      // Who each speaker is, among everyone booked around the recording.
      const identified = anchorsFor({
        recordingStartAt: row.recordingStartAt,
        speakers,
        staff,
        parts: leadsOf(row.candidates).map((lead) => ({ part: lead.leadId, leadId: lead.leadId })),
        leads: leadsOf(row.candidates),
      });
      const anchors = identified.find((p) => p.part === row.leadId)?.anchors ?? [];
      // A speaker identified as another booked person; or, on a match by time
      // alone, one who gave a full name that isn't this meeting's person.
      const someoneElse =
        identified.some((p) => p.part !== row.leadId && p.anchors.length > 0) ||
        (row.byTimeOnly &&
          anchors.length === 0 &&
          speakers.some(
            (sp) => sp.words >= REAL_SPEECH_WORDS && staffKind(sp, staff) === null && nameTokens(sp.name).length >= 2,
          ));
      if (someoneElse || hasSecondCaller({ anchors, speakers, staff })) {
        shared.push({ recordingId: row.recordingId, meetingId: row.meetingId });
        totals.shared++;
      } else {
        single.push(row.recordingId);
        totals.single++;
      }
    }
    if (!a.dryRun) await ctx.runMutation(internal.fathom.recovery.settleLegacy, { single, shared });
    if (page.cursor !== null) {
      await ctx.scheduler.runAfter(500, internal.fathom.recovery.assessLegacy, {
        dryRun: a.dryRun,
        cursor: page.cursor,
        totals,
      });
      return { ...totals, done: false };
    }
    log.info("fathom.legacy.assessed", { dryRun: a.dryRun, ...totals });
    return { ...totals, done: true };
  },
});

/**
 * How many matched recordings with a live transcript were never assessed:
 * zero once the check has run. It reads the newest recordings, up to
 * `UNASSESSED_SCAN` or what one query may read; `complete` is false when
 * there are more than it read.
 */
export const unassessedCount = internalQuery({
  args: {},
  returns: v.object({ unassessed: v.number(), scanned: v.number(), complete: v.boolean() }),
  handler: async (ctx) => {
    const now = Date.now();
    // Stops at the row limit or before the transaction's own read limits, whichever comes first.
    const { rows, capped } = await readLiveQueryRows(
      ctx.db
        .query("callRecordings")
        .withIndex("by_transcriptDeletedAt_and_createdAt", (q) => q.eq("transcriptDeletedAt", undefined))
        .order("desc"),
      UNASSESSED_SCAN,
      createLiveReadState(ctx),
    );
    return {
      unassessed: rows.filter(
        (row) =>
          row.scope === undefined &&
          !isPart(row) &&
          row.matchStatus === "matched" &&
          row.transcriptStorageId &&
          expiry(row) > now,
      ).length,
      scanned: rows.length,
      complete: !capped,
    };
  },
});

type RematchPage = { rows: RematchRow[]; grantId: Id<"fathomGrants"> | null; next: string | null };
type RematchRow = {
  recordingId: Id<"callRecordings">;
  storageId: Id<"_storage"> | null;
  /** No transcript was ever stored, so Fathom may have one by now. */
  canFetch: boolean;
  fathomRecordingId: number;
  recordingStartAt: number;
  recordingEndAt: number;
  inviteeEmails: string[];
  recordedByEmail: string;
  recorderDisplayName?: string;
};

/** A closer's stored recordings no person has decided on, newest first. */
export const rematchPage = internalQuery({
  args: { tenantId: v.id("tenants"), userId: v.id("users"), cursor: v.union(v.string(), v.null()) },
  returns: v.any(),
  handler: async (ctx, a): Promise<RematchPage> => {
    // A cursor, not a creation time: two rows can share one.
    const result = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_recordedByUserId_and_matchStatus", (q) =>
        q.eq("tenantId", a.tenantId).eq("recordedByUserId", a.userId).eq("matchStatus", "unmatched"),
      )
      .order("desc")
      .paginate({ cursor: a.cursor, numItems: PAGE });
    const page = result.page;
    const now = Date.now();
    const connection = await ctx.db
      .query("fathomCloserConnections")
      .withIndex("by_tenantId_and_userId", (q) => q.eq("tenantId", a.tenantId).eq("userId", a.userId))
      .first();
    return {
      rows: page
        .filter((row) => !decidedByPerson(row) && !isPart(row) && expiry(row) > now)
        .map((row) => ({
          recordingId: row._id,
          storageId: row.transcriptDeletedAt === undefined ? (row.transcriptStorageId ?? null) : null,
          canFetch: row.transcriptDeletedAt === undefined && !row.transcriptStorageId,
          fathomRecordingId: row.fathomRecordingId,
          recordingStartAt: row.recordingStartAt,
          recordingEndAt: row.recordingEndAt,
          inviteeEmails: row.inviteeEmails,
          recordedByEmail: row.recordedByEmail,
          recorderDisplayName: row.recorderDisplayName,
        })),
      grantId: connection?.status === "active" ? (connection.currentGrantId ?? null) : null,
      next: result.isDone ? null : result.continueCursor,
    };
  },
});

export const matchContextFor = internalQuery({
  args: { tenantId: v.id("tenants"), userId: v.id("users"), recordingStartAt: v.number(), recordingEndAt: v.number() },
  returns: v.any(),
  handler: async (ctx, a) => loadMatchContext(ctx, a),
});

/** Gives a stored recording the transcript Fathom didn't have when it was first read. */
export const installTranscript = internalMutation({
  args: { recordingId: v.id("callRecordings"), storageId: v.id("_storage"), lineCount: v.number() },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get("callRecordings", a.recordingId);
    // Only a recording nobody has decided on: a person may have assigned it while Fathom answered.
    if (
      !row ||
      isPart(row) ||
      row.matchStatus !== "unmatched" ||
      decidedByPerson(row) ||
      row.transcriptStorageId ||
      row.transcriptDeletedAt !== undefined ||
      expiry(row) <= Date.now()
    )
      return false;
    await ctx.db.patch("callRecordings", row._id, {
      transcriptStorageId: a.storageId,
      transcriptLineCount: a.lineCount,
      transcriptExpiresAt: row.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000,
    });
    return true;
  },
});

export const applyRematch = internalMutation({
  args: {
    recordingId: v.id("callRecordings"),
    links: v.array(
      v.object({
        meetingId: v.id("meetings"),
        method: v.union(v.literal("time_email"), v.literal("speaker_name")),
        leadId: v.optional(v.id("leads")),
      }),
    ),
    suggestions: v.array(v.id("meetings")),
    whole: v.boolean(),
    several: v.boolean(),
    // The transcript the evidence was read from; null when there was none.
    transcriptStorageId: v.union(v.id("_storage"), v.null()),
  },
  returns: v.string(),
  handler: async (ctx, a) => {
    // "One call" was decided from that transcript. If the recording has
    // another by now (a second run fetched one), the decision isn't about it.
    const row = await ctx.db.get("callRecordings", a.recordingId);
    const current = row && row.transcriptDeletedAt === undefined ? (row.transcriptStorageId ?? null) : null;
    if (!row || current !== a.transcriptStorageId) return "untouched";
    return applyEvidence(
      ctx,
      a.recordingId,
      { links: a.links, suggestions: a.suggestions, whole: a.whole, several: a.several },
      Date.now(),
    );
  },
});

/**
 * Runs the matcher over a closer's stored unmatched recordings, fetching a
 * transcript Fathom has by now for one that came without. Evidence links a
 * recording; anything less leaves a suggestion. A recording Fathom says has
 * no transcript is still matched by who was invited, as a new one is.
 */
export const rematch = internalAction({
  args: {
    tenantId: v.id("tenants"),
    userId: v.id("users"),
    cursor: v.optional(v.union(v.string(), v.null())),
    matched: v.optional(v.number()),
    // How many times this page has waited for Fathom.
    retries: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const page: RematchPage = await ctx.runQuery(internal.fathom.recovery.rematchPage, {
      tenantId: a.tenantId,
      userId: a.userId,
      cursor: a.cursor ?? null,
    });
    let matched = a.matched ?? 0;
    for (const row of page.rows) {
      let lines: TranscriptLine[] = [];
      let readFrom = row.storageId;
      try {
        if (row.storageId) {
          const blob = await ctx.storage.get(row.storageId);
          const parsed = blob && blob.size <= MAX_SOURCE_BYTES ? stored.safeParse(JSON.parse(await blob.text())) : null;
          // A file that can't be read says nothing about who spoke.
          if (!parsed?.success) continue;
          lines = parsed.data;
        } else if (row.canFetch && !page.grantId) {
          // Fathom can't be asked whether it has a transcript by now: nothing is decided without knowing.
          continue;
        } else if (page.grantId && row.canFetch) {
          const response = await grantFetch(ctx, page.grantId, `/recordings/${row.fathomRecordingId}/transcript`, {}, { heavy: true });
          const body = z.object({ transcript: z.unknown() }).parse(await response.json());
          const fetched = parseTranscript(body.transcript ?? []);
          if (fetched.length) {
            const storageId = await ctx.storage.store(new Blob([JSON.stringify(fetched)], { type: "application/json" }));
            const installed = await ctx.runMutation(internal.fathom.recovery.installTranscript, {
              recordingId: row.recordingId,
              storageId,
              lineCount: fetched.length,
            });
            if (!installed) {
              // A person decided on it meanwhile.
              await ctx.storage.delete(storageId);
              continue;
            }
            lines = fetched;
            readFrom = storageId;
          }
        }
      } catch (error) {
        // Fathom asked to wait: the same page runs again after the wait, so
        // this recording isn't passed over. Recordings before it on the page
        // are matched already or come out the same.
        if (error instanceof FathomRetry && (a.retries ?? 0) < MAX_FETCH_RETRIES) {
          await ctx.scheduler.runAfter(
            Math.min(Math.max(error.delayMs, 1000), MAX_RETRY_WAIT_MS),
            internal.fathom.recovery.rematch,
            {
              tenantId: a.tenantId,
              userId: a.userId,
              cursor: a.cursor ?? null,
              matched,
              retries: (a.retries ?? 0) + 1,
            },
          );
          return null;
        }
        // Still failing, or a file that can't be parsed: it waits for the next run.
        // A new error with a fixed message: the caught one can quote transcript text.
        const busy = error instanceof FathomRetry;
        reportError(
          "fathom.rematch.skipped",
          new Error(busy ? "Fathom asked to wait more times than a rematch allows" : "A recording's transcript could not be read"),
          {
            severity: "warning",
            integration: "fathom",
            fingerprint: `fathom.rematch.skipped:${busy ? "fathom_busy" : "unreadable"}`,
            tenantId: a.tenantId,
            userId: a.userId,
            recordingId: row.recordingId,
          },
        );
        continue;
      }
      const context = await ctx.runQuery(internal.fathom.recovery.matchContextFor, {
        tenantId: a.tenantId,
        userId: a.userId,
        recordingStartAt: row.recordingStartAt,
        recordingEndAt: row.recordingEndAt,
      });
      if (!context) continue;
      const { staffOnly: _staffOnly, ...evidence } = evidenceFor(context, row, lines);
      const outcome: string = await ctx.runMutation(internal.fathom.recovery.applyRematch, {
        recordingId: row.recordingId,
        ...evidence,
        transcriptStorageId: readFrom,
      });
      if (outcome === "single" || outcome === "shared") matched++;
    }
    if (page.next !== null)
      await ctx.scheduler.runAfter(1000, internal.fathom.recovery.rematch, {
        tenantId: a.tenantId,
        userId: a.userId,
        cursor: page.next,
        matched,
      });
    else log.info("fathom.rematch.finished", { tenantId: a.tenantId, userId: a.userId, matched });
    return null;
  },
});
