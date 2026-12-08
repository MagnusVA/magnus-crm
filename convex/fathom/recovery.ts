import { v, type Infer, type ObjectType } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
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
import { loadMatchContext, proposeFor, type MatchContext } from "./ingest";
import {
  applyEvidence,
  demoteToShared,
  executePlan,
  isPart,
  partsOf,
  planEvidence,
  readable,
  rulesNow,
  type EvidencePlan,
} from "./parts";
import { decidedByPerson, FATHOM_RULES, requireHumanMarksChecked, type FathomRule } from "./rules";
import { withdrawAutomatic } from "./withdraw";
import { anchorsFor } from "./segments";
import { FathomRetry } from "./client";
import { grantFetch } from "./tokens";
import {
  autoMatchMethod,
  autoRule,
  deskReason,
  evidenceProposalFields,
  meetingStatus,
  parseTranscript,
  type TranscriptLine,
} from "./validators";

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
    // The transcript the evidence was read from; null when there was none.
    transcriptStorageId: v.union(v.id("_storage"), v.null()),
    ...evidenceProposalFields,
  },
  returns: v.string(),
  handler: async (ctx, { recordingId, transcriptStorageId, ...proposal }) => {
    // "One call" was decided from that transcript. If the recording has
    // another by now (a second run fetched one), the decision isn't about it.
    const row = await ctx.db.get("callRecordings", recordingId);
    const current = row && row.transcriptDeletedAt === undefined ? (row.transcriptStorageId ?? null) : null;
    if (!row || current !== transcriptStorageId) return "untouched";
    return applyEvidence(ctx, recordingId, proposal, Date.now());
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
      const { proposal } = await proposeFor(ctx, a.tenantId, context, row, lines);
      const outcome: string = await ctx.runMutation(internal.fathom.recovery.applyRematch, {
        recordingId: row.recordingId,
        ...proposal,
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

/*
 * The re-check: the waiting recordings, matched again under the rules that
 * are on, by an operator from the CLI (plan PR 1 step 8, PR 6). One runner,
 * with a dry run that writes and schedules nothing:
 *
 * 1. `recheckPage` lists a tenant's waiting recordings five at a time, ids
 *    only, up to a cutoff. The operator keeps the ids and drives the cursor.
 * 2. `recheck` with `dryRun: true` says what each would become. `assume`
 *    reads named rules as on, to try a rule before switching it on.
 * 3. `recheck` with `dryRun: false` on the same ids writes only what can be
 *    taken back: whole placements, promotions and list dismissals.
 * 4. `recheckCheck` checks the result; `recheckReverse` takes the writes back.
 */
const MAX_RECHECK_IDS = 25;
const ruleName = v.union(v.literal("overlap"), v.literal("timeName"), v.literal("nonSalesList"));
const skipCause = v.union(
  v.literal("decided"),
  v.literal("verified_slice"),
  v.literal("no_transcript"),
  v.literal("expired"),
  v.literal("overflow"),
  v.literal("changed"),
  v.literal("not_waiting"),
  v.literal("missing"),
);
export const recheckResult = v.object({
  recordingId: v.id("callRecordings"),
  disposition: v.union(
    // Whole on `meetingId`, by `method`, with `rule` when a new rule allowed it.
    v.literal("place"),
    // A recording of several calls back to one.
    v.literal("promote"),
    // Set aside as a listed contact's call.
    v.literal("set_aside"),
    // Several calls: left for the split card.
    v.literal("split"),
    v.literal("waiting"),
    v.literal("skipped"),
  ),
  meetingId: v.optional(v.id("meetings")),
  method: v.optional(autoMatchMethod),
  rule: v.optional(autoRule),
  reason: v.optional(deskReason),
  cause: v.optional(skipCause),
  /** The revision the run read, and the one after its write. */
  revisionBefore: v.number(),
  revision: v.number(),
  written: v.boolean(),
});
type RecheckResult = Infer<typeof recheckResult>;
type RecheckSource =
  | { skip: Infer<typeof skipCause>; revision: number }
  | {
      revision: number;
      storageId: Id<"_storage">;
      recording: {
        recordingStartAt: number;
        recordingEndAt: number;
        inviteeEmails: string[];
        recordedByEmail: string;
        recorderDisplayName?: string;
      };
      context: MatchContext;
    };

/** A tenant's waiting recordings nobody decided, five per page, ids only. `split`: several calls waiting for times. */
export const recheckPage = internalQuery({
  args: {
    tenantId: v.id("tenants"),
    lane: v.union(v.literal("waiting"), v.literal("split")),
    cutoff: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({ ids: v.array(v.id("callRecordings")), cursor: v.union(v.string(), v.null()) }),
  handler: async (ctx, a) => {
    const result =
      a.lane === "waiting"
        ? await ctx.db
            .query("callRecordings")
            .withIndex("by_tenantId_and_matchStatus_and_createdAt", (q) =>
              q.eq("tenantId", a.tenantId).eq("matchStatus", "unmatched").lte("createdAt", a.cutoff),
            )
            .paginate({ cursor: a.cursor, numItems: PAGE })
        : await ctx.db
            .query("callRecordings")
            .withIndex("by_tenantId_and_reviewState", (q) => q.eq("tenantId", a.tenantId).eq("reviewState", "needs_review"))
            .paginate({ cursor: a.cursor, numItems: PAGE });
    const ids = result.page
      .filter(
        (row) =>
          !isPart(row) &&
          !decidedByPerson(row) &&
          row.createdAt <= a.cutoff &&
          (a.lane === "waiting" || (row.matchStatus === "matched" && row.scope === "shared" && row.meetingId === undefined)),
      )
      .map((row) => row._id);
    return { ids, cursor: result.isDone ? null : result.continueCursor };
  },
});

/** One waiting recording and what matching it needs, read in its own transaction. */
export const recheckSource = internalQuery({
  args: { tenantId: v.id("tenants"), recordingId: v.id("callRecordings"), assume: v.array(ruleName) },
  returns: v.any(),
  handler: async (ctx, a): Promise<RecheckSource> => {
    const row = await ctx.db.get("callRecordings", a.recordingId);
    const revision = row?.partsRevision ?? 0;
    const skip = (cause: Infer<typeof skipCause>): RecheckSource => ({ skip: cause, revision });
    if (!row || row.tenantId !== a.tenantId || !row.recordedByUserId) return skip("missing");
    if (isPart(row)) return skip("not_waiting");
    if (decidedByPerson(row)) return skip("decided");
    const splitWaiting = row.matchStatus === "matched" && row.scope === "shared" && row.meetingId === undefined;
    if (row.matchStatus !== "unmatched" && !splitWaiting) return skip("not_waiting");
    if (row.scope === "shared" && (await partsOf(ctx, row._id)).some((part) => part.slice !== undefined))
      return skip("verified_slice");
    if (!row.transcriptStorageId || row.transcriptDeletedAt !== undefined) return skip("no_transcript");
    if (!readable(row, Date.now())) return skip("expired");
    const context = await loadMatchContext(ctx, {
      tenantId: row.tenantId,
      userId: row.recordedByUserId,
      recordingStartAt: row.recordingStartAt,
      recordingEndAt: row.recordingEndAt,
      assume: a.assume,
    });
    if (!context) return skip("missing");
    if (context.overflow) return skip("overflow");
    return {
      revision,
      storageId: row.transcriptStorageId,
      recording: {
        recordingStartAt: row.recordingStartAt,
        recordingEndAt: row.recordingEndAt,
        inviteeEmails: row.inviteeEmails,
        recordedByEmail: row.recordedByEmail,
        recorderDisplayName: row.recorderDisplayName,
      },
      context,
    };
  },
});

export const recheckGate = internalQuery({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await requireHumanMarksChecked(ctx);
    return null;
  },
});

const recheckArgs = {
  tenantId: v.id("tenants"),
  recordingId: v.id("callRecordings"),
  expectedRevision: v.number(),
  transcriptStorageId: v.id("_storage"),
  /** The status the evidence read for each meeting it links. */
  seen: v.array(v.object({ meetingId: v.id("meetings"), status: meetingStatus })),
  ...evidenceProposalFields,
};
type RecheckArgs = ObjectType<typeof recheckArgs>;

/**
 * Decides one recording on current rows, and with `write` applies what may
 * be taken back. Refuses a recording that changed since the run read it:
 * its revision, its transcript, or the status of a meeting it would link.
 */
async function recheckOne(
  ctx: QueryCtx | MutationCtx,
  a: RecheckArgs,
  rules: Record<FathomRule, boolean>,
  write: ((plan: EvidencePlan, row: Doc<"callRecordings">) => Promise<number | null>) | null,
): Promise<RecheckResult> {
  const { tenantId, recordingId, expectedRevision, transcriptStorageId, seen, ...proposal } = a;
  const row = await ctx.db.get("callRecordings", recordingId);
  const base = { recordingId, revisionBefore: expectedRevision, revision: row?.partsRevision ?? 0, written: false };
  const skipped = (cause: Infer<typeof skipCause>): RecheckResult => ({ ...base, disposition: "skipped", cause });
  if (!row || row.tenantId !== tenantId) return skipped("missing");
  if (decidedByPerson(row)) return skipped("decided");
  if ((row.partsRevision ?? 0) !== expectedRevision || row.transcriptStorageId !== transcriptStorageId)
    return skipped("changed");
  if (!readable(row, Date.now())) return skipped("expired");
  for (const booking of seen) {
    const meeting = await ctx.db.get("meetings", booking.meetingId);
    if (!meeting || meeting.status !== booking.status) return skipped("changed");
  }
  const plan = await planEvidence(ctx, row, proposal, { rules, promote: true });
  switch (plan.kind) {
    case "untouched":
      return skipped(plan.cause);
    case "shared":
      return { ...base, disposition: "split" };
    case "unmatched":
      return { ...base, disposition: "waiting", reason: plan.reason };
  }
  const found: RecheckResult =
    plan.kind === "listed"
      ? { ...base, disposition: "set_aside", rule: "list" }
      : plan.kind === "promote"
        ? { ...base, disposition: "promote", meetingId: plan.link.meetingId, method: plan.link.method, rule: "promotion" }
        : { ...base, disposition: "place", meetingId: plan.link.meetingId, method: plan.link.method, rule: plan.stamp };
  if (!write) return found;
  const revision = await write(plan, row);
  return revision === null ? skipped("changed") : { ...found, revision, written: true };
}

/** The dry run's answer for one recording: what a write would do now, with `assume` read as on. */
export const recheckPlan = internalQuery({
  args: { ...recheckArgs, assume: v.array(ruleName) },
  returns: recheckResult,
  handler: async (ctx, { assume, ...a }) => {
    const tenant = await ctx.db.get("tenants", a.tenantId);
    const now = rulesNow(tenant);
    const rules = Object.fromEntries(FATHOM_RULES.map((rule) => [rule, now[rule] || assume.includes(rule)])) as Record<
      FathomRule,
      boolean
    >;
    return recheckOne(ctx, a, rules, null);
  },
});

/** Applies one recording's re-check, with only the rules switched on now. */
export const recheckApply = internalMutation({
  args: recheckArgs,
  returns: recheckResult,
  handler: async (ctx, a) => {
    await requireHumanMarksChecked(ctx);
    const tenant = await ctx.db.get("tenants", a.tenantId);
    return recheckOne(ctx, a, rulesNow(tenant), async (plan, row) => {
      const { outcome, revision } = await executePlan(ctx, row, plan, Date.now());
      return outcome === "single" || outcome === "promoted" || outcome === "listed" ? revision : null;
    });
  },
});

/**
 * Re-checks a fixed list of a tenant's waiting recordings. A dry run writes
 * and schedules nothing; `assume` reads named rules as on. Applying needs the
 * `humanDecided` backfill's check to have passed, uses only the rules that
 * are on, and writes one recording per mutation. Returns enums and ids only:
 * `npx convex run fathom/recovery:recheck '{"tenantId":"...","ids":[...],"dryRun":true}'`.
 */
export const recheck = internalAction({
  args: {
    tenantId: v.id("tenants"),
    ids: v.array(v.id("callRecordings")),
    dryRun: v.boolean(),
    assume: v.optional(v.array(ruleName)),
  },
  returns: v.array(recheckResult),
  handler: async (ctx, a): Promise<RecheckResult[]> => {
    if (a.ids.length > MAX_RECHECK_IDS) throw new Error(`Re-check at most ${MAX_RECHECK_IDS} recordings at once`);
    const assume = a.assume ?? [];
    if (!a.dryRun) {
      if (assume.length > 0) throw new Error("Applying uses only the rules that are switched on");
      await ctx.runQuery(internal.fathom.recovery.recheckGate, {});
    }
    const results: RecheckResult[] = [];
    for (const recordingId of [...new Set(a.ids)]) {
      const source: RecheckSource = await ctx.runQuery(internal.fathom.recovery.recheckSource, {
        tenantId: a.tenantId,
        recordingId,
        assume: a.dryRun ? assume : [],
      });
      const skipped = (cause: Infer<typeof skipCause>, revision: number): RecheckResult => ({
        recordingId,
        disposition: "skipped",
        cause,
        revisionBefore: revision,
        revision,
        written: false,
      });
      if ("skip" in source) {
        results.push(skipped(source.skip, source.revision));
        continue;
      }
      const lines = await readStored(ctx, source.storageId);
      if (!lines) {
        results.push(skipped("no_transcript", source.revision));
        continue;
      }
      const { proposal } = await proposeFor(ctx, a.tenantId, source.context, source.recording, lines);
      const seen = proposal.links.flatMap((link) => {
        const status = source.context.candidates.find((c) => c.meetingId === link.meetingId)?.status;
        return status ? [{ meetingId: link.meetingId, status }] : [];
      });
      const args = {
        tenantId: a.tenantId,
        recordingId,
        expectedRevision: source.revision,
        transcriptStorageId: source.storageId,
        seen,
        ...proposal,
      };
      results.push(
        a.dryRun
          ? await ctx.runQuery(internal.fathom.recovery.recheckPlan, { ...args, assume })
          : await ctx.runMutation(internal.fathom.recovery.recheckApply, args),
      );
    }
    const counts: Record<string, number> = {};
    for (const r of results) counts[r.disposition] = (counts[r.disposition] ?? 0) + 1;
    log.info("fathom.recheck.ran", { tenantId: a.tenantId, dryRun: a.dryRun, ...counts });
    return results;
  },
});

/**
 * Takes back what an apply run wrote, at the revisions it returned. A
 * recording a person touched since is left as it is.
 */
export const recheckReverse = internalMutation({
  args: { items: v.array(v.object({ recordingId: v.id("callRecordings"), revision: v.number() })) },
  returns: v.array(
    v.object({
      recordingId: v.id("callRecordings"),
      outcome: v.union(v.literal("withdrawn"), v.literal("stale"), v.literal("decided"), v.literal("not_automatic")),
    }),
  ),
  handler: async (ctx, a) => {
    if (a.items.length > MAX_RECHECK_IDS) throw new Error(`Reverse at most ${MAX_RECHECK_IDS} recordings at once`);
    // It undoes what an apply wrote, and an apply needs the same check.
    await requireHumanMarksChecked(ctx);
    const now = Date.now();
    const out = [];
    for (const item of a.items)
      out.push({
        recordingId: item.recordingId,
        outcome: await withdrawAutomatic(ctx, { recordingId: item.recordingId, expectedRevision: item.revision }, now),
      });
    return out;
  },
});

/**
 * The check after a run: every recording on the list is placed, waiting
 * with a reason, or skipped with a cause; no recording a person decided was
 * written; and every new link is to a meeting of the same tenant and recorder.
 */
export const recheckCheck = internalQuery({
  args: { tenantId: v.id("tenants"), results: v.array(recheckResult) },
  returns: v.object({
    ok: v.boolean(),
    problems: v.array(v.object({ recordingId: v.id("callRecordings"), problem: v.string() })),
  }),
  handler: async (ctx, a) => {
    const problems: { recordingId: Id<"callRecordings">; problem: string }[] = [];
    for (const r of a.results) {
      const problem = (text: string) => problems.push({ recordingId: r.recordingId, problem: text });
      const row = await ctx.db.get("callRecordings", r.recordingId);
      if (!row) {
        if (r.cause !== "missing") problem("missing");
        continue;
      }
      if (row.tenantId !== a.tenantId) {
        problem("other_tenant");
        continue;
      }
      if (r.disposition === "skipped" && !r.cause) problem("skipped_without_cause");
      if (r.disposition === "waiting" && !r.reason) problem("waiting_without_reason");
      if (decidedByPerson(row) && row.autoRule !== undefined) problem("rule_on_decided_row");
      if (r.cause === "decided" && (row.partsRevision ?? 0) !== r.revisionBefore) problem("decided_row_changed");
      // Only while the row is as the run left it: a person or a reversal may have moved it since.
      if (!r.written || (row.partsRevision ?? 0) !== r.revision) continue;
      if (r.disposition === "set_aside") {
        if (row.matchStatus !== "ignored" || row.deskReason !== "listed_contact" || row.autoRule !== "list")
          problem("not_set_aside");
        continue;
      }
      const meeting = row.meetingId ? await ctx.db.get("meetings", row.meetingId) : null;
      if (row.matchStatus !== "matched" || row.scope !== "single" || !meeting || row.meetingId !== r.meetingId)
        problem("not_placed");
      else if (meeting.tenantId !== row.tenantId || meeting.assignedCloserId !== row.recordedByUserId)
        problem("link_outside_tenant_or_recorder");
    }
    return { ok: problems.length === 0, problems };
  },
});

/** A stored transcript, or null when it can't be read. */
async function readStored(ctx: ActionCtx, storageId: Id<"_storage">): Promise<TranscriptLine[] | null> {
  try {
    const blob = await ctx.storage.get(storageId);
    if (!blob || blob.size > MAX_SOURCE_BYTES) return null;
    const parsed = stored.safeParse(JSON.parse(await blob.text()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
