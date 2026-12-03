import { v } from "convex/values";
import { z } from "zod";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { log, reportError } from "../lib/observability/log";
import {
  meetingSchema,
  parseTranscript,
  recordingFields,
  recordingInput,
  summarySchema,
  type TranscriptLine,
} from "./validators";
import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";
import {
  assessWhole,
  CANDIDATE_AFTER_MS,
  CANDIDATE_BEFORE_MS,
  isStaffOnly,
  matchEvidence,
  REAL_SPEECH_WORDS,
  staffForRecording,
  summarizeSpeakers,
  type Candidate,
  type Staff,
} from "./evidence";
import { applyEvidence } from "./parts";
import { cutCandidates, guestFlags } from "./segments";
import { FathomRetry } from "./client";
import { FathomAuthLost, grantFetch } from "./tokens";
import { normalizeRecorderEmail, recorderVerdict } from "./ownership";
import { liveGrant } from "./grantLifecycle";

/**
 * Per-closer ingestion. A receipt (`fathomWebhookEvents` with `grantId`)
 * holds one delivery or one listed recording; `process` reads it, asks
 * `classify` whose it is, fetches what's missing with the grant's token and
 * hands it to `commit`. The recorder decides ownership, never the token:
 * see ownership.ts. Ingestion never writes to an existing recording.
 */
export const RECEIPT_LIFETIME_MS = 7 * 86_400_000;
/** A receipt no job has finished this long after it was due is stranded. */
export const STALE_AFTER_MS = 30 * 60_000;
export const MAX_ATTEMPTS = 8;
const TRANSCRIPT_DAYS = 90;

/**
 * Stores one receipt and schedules its processing, unless the same message
 * was already received. Returns false for a duplicate; the caller then
 * deletes the payload file it stored. `delayMs` spreads a listed page's
 * receipts so their transcript fetches don't all wait on the rate limit.
 */
export async function insertReceipt(
  ctx: MutationCtx,
  args: {
    grant: Doc<"fathomGrants">;
    webhookMessageId: string;
    payloadStorageId: Id<"_storage">;
    delayMs?: number;
  },
): Promise<boolean> {
  const duplicate = await ctx.db
    .query("fathomWebhookEvents")
    .withIndex("by_tenantId_and_webhookMessageId", (q) =>
      q.eq("tenantId", args.grant.tenantId).eq("webhookMessageId", args.webhookMessageId),
    )
    .unique();
  if (duplicate) return false;
  const now = Date.now();
  const delayMs = args.delayMs ?? 0;
  const eventId = await ctx.db.insert("fathomWebhookEvents", {
    tenantId: args.grant.tenantId,
    grantId: args.grant._id,
    webhookMessageId: args.webhookMessageId,
    receivedAt: now,
    payload: "",
    payloadStorageId: args.payloadStorageId,
    status: "pending",
    nextAttemptAt: now + delayMs + STALE_AFTER_MS,
    ...(args.webhookMessageId.startsWith("hist:") ? { fromHistory: true } : {}),
  });
  const processJobId = await ctx.scheduler.runAfter(delayMs, internal.fathom.ingest.process, {
    eventId,
  });
  await ctx.db.patch("fathomWebhookEvents", eventId, { processJobId });
  return true;
}

/** A delivery on a grant's webhook route. False if the grant no longer counts. */
export const receive = internalMutation({
  args: {
    grantId: v.id("fathomGrants"),
    webhookMessageId: v.string(),
    payloadStorageId: v.id("_storage"),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const live = await liveGrant(ctx, a.grantId);
    if (!live) return false;
    const inserted = await insertReceipt(ctx, {
      grant: live.grant,
      webhookMessageId: a.webhookMessageId,
      payloadStorageId: a.payloadStorageId,
    });
    await ctx.db.patch("fathomCloserConnections", live.connection._id, {
      lastWebhookAt: Date.now(),
    });
    return inserted;
  },
});

export const event = internalQuery({
  args: { eventId: v.id("fathomWebhookEvents") },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id("fathomWebhookEvents"),
      tenantId: v.id("tenants"),
      grantId: v.optional(v.id("fathomGrants")),
      status: v.string(),
      payload: v.string(),
      payloadStorageId: v.optional(v.id("_storage")),
    }),
  ),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    return e
      ? {
          _id: e._id,
          tenantId: e.tenantId,
          grantId: e.grantId,
          status: e.status,
          payload: e.payload,
          payloadStorageId: e.payloadStorageId,
        }
      : null;
  },
});

/** Whether a receipt with this message id holds this payload file. */
export const receiptHoldsFile = internalQuery({
  args: {
    tenantId: v.id("tenants"),
    webhookMessageId: v.string(),
    payloadStorageId: v.id("_storage"),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const receipt = await ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_tenantId_and_webhookMessageId", (q) =>
        q.eq("tenantId", a.tenantId).eq("webhookMessageId", a.webhookMessageId),
      )
      .unique();
    return receipt?.payloadStorageId === a.payloadStorageId;
  },
});

export const exists = internalQuery({
  args: { tenantId: v.id("tenants"), fathomRecordingId: v.number() },
  returns: v.boolean(),
  handler: async (ctx, a) =>
    Boolean(
      await ctx.db
        .query("callRecordings")
        .withIndex("by_tenantId_and_fathomRecordingId", (q) =>
          q.eq("tenantId", a.tenantId).eq("fathomRecordingId", a.fathomRecordingId),
        )
        .first(),
    ),
});

const isOpen = (e: Doc<"fathomWebhookEvents">) => e.status === "pending" || e.status === "failed";

/** The grant stopped counting while this receipt waited: it isn't retried. */
async function markFenced(ctx: MutationCtx, e: Doc<"fathomWebhookEvents">) {
  await ctx.db.patch("fathomWebhookEvents", e._id, {
    status: "failed",
    error: "The Fathom connection changed. Not retried.",
    nextAttemptAt: undefined,
  });
}

/** An internal call: its content goes, and the 7-day trace call insights reads stays. */
async function dropAsInternal(
  ctx: MutationCtx,
  e: Doc<"fathomWebhookEvents">,
  a: { email: string; recordingStartAt: number; recordingEndAt: number; reason: string },
) {
  if (e.payloadStorageId) await ctx.storage.delete(e.payloadStorageId);
  await ctx.db.patch("fathomWebhookEvents", e._id, {
    status: "dropped",
    payload: "",
    payloadStorageId: undefined,
    processedAt: Date.now(),
    nextAttemptAt: undefined,
    droppedRecordedByEmail: a.email,
    droppedRecordingStartAt: a.recordingStartAt,
    droppedRecordingEndAt: a.recordingEndAt,
  });
  log.info("fathom.event.dropped", { tenantId: e.tenantId, reason: a.reason });
}

/** Someone else's recording, or one nobody can own yet: kept nowhere. */
async function discard(ctx: MutationCtx, e: Doc<"fathomWebhookEvents">) {
  if (e.payloadStorageId) await ctx.storage.delete(e.payloadStorageId);
  await ctx.db.delete("fathomWebhookEvents", e._id);
}

/**
 * Decides what happens to a receipt before anything is fetched:
 * - the closer's own call: process it;
 * - their own internal call (Fathom says every invitee is on the team): drop
 *   it, keeping the 7-day trace call insights reads;
 * - someone else's call: discard it and count it;
 * - a login nobody owns yet, first seen on the closer's own-recordings
 *   webhook: hold it as a candidate for an admin to approve, and discard the
 *   call (the history import brings it back after approval).
 * A recording under the closer's Magnus email proves the account by itself.
 */
export const classify = internalMutation({
  args: {
    eventId: v.id("fathomWebhookEvents"),
    recorderEmail: v.string(),
    recorderName: v.optional(v.string()),
    onlyInternal: v.boolean(),
    recordingStartAt: v.number(),
    recordingEndAt: v.number(),
    title: v.string(),
  },
  returns: v.union(v.null(), v.object({ userId: v.id("users") })),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    if (!e?.grantId || !isOpen(e)) return null;
    const live = await liveGrant(ctx, e.grantId);
    if (!live) {
      await markFenced(ctx, e);
      return null;
    }
    const { grant, connection, user } = live;
    const email = normalizeRecorderEmail(a.recorderEmail);
    const verdict = await recorderVerdict(ctx, grant, email);
    // Only a signed delivery on the closer's own-recordings webhook proves
    // whose account this is; a listing can include calls shared into it.
    const fromWebhook = e.webhookMessageId.startsWith("oauth:");
    if (verdict === "own") {
      if (fromWebhook && !grant.provenEmail && email === normalizeRecorderEmail(user.email)) {
        // The account is the closer's Magnus login: any waiting login was someone else's.
        await ctx.db.patch("fathomGrants", grant._id, {
          provenEmail: email,
          provenBy: "magnus_email",
          provenAt: Date.now(),
          candidate: undefined,
        });
        await ctx.db.patch("fathomCloserConnections", connection._id, { accountEmail: email });
      }
      // Internal only when Fathom says every invitee is on the team.
      if (a.onlyInternal) {
        await dropAsInternal(ctx, e, {
          email,
          recordingStartAt: a.recordingStartAt,
          recordingEndAt: a.recordingEndAt,
          reason: "internal_only",
        });
        return null;
      }
      return { userId: grant.userId };
    }
    const candidateWanted =
      verdict === "unknown" &&
      fromWebhook &&
      !grant.provenEmail &&
      !grant.candidate &&
      !(grant.rejectedEmails ?? []).includes(email);
    if (candidateWanted) {
      const nearby = await ctx.db
        .query("meetings")
        .withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt", (q) =>
          q
            .eq("tenantId", grant.tenantId)
            .eq("assignedCloserId", grant.userId)
            .gte("scheduledAt", a.recordingStartAt - 30 * 60_000)
            .lte("scheduledAt", a.recordingStartAt + 30 * 60_000),
        )
        .first();
      await ctx.db.patch("fathomGrants", grant._id, {
        candidate: {
          email,
          ...(a.recorderName ? { name: a.recorderName } : {}),
          seenAt: Date.now(),
          callTitle: a.title,
          recordingStartAt: a.recordingStartAt,
          matchedOwnMeeting: nearby !== null,
        },
      });
      log.info("fathom.account.candidate", {
        tenantId: e.tenantId,
        connectionId: connection._id,
      });
    } else if (!(verdict === "unknown" && grant.candidate?.email === email)) {
      await ctx.db.patch("fathomGrants", grant._id, {
        otherRecorderDrops: (grant.otherRecorderDrops ?? 0) + 1,
      });
      log.info("fathom.event.dropped", { tenantId: e.tenantId, reason: `recorder_${verdict}` });
    }
    await discard(ctx, e);
    return null;
  },
});

/**
 * Stores a new recording and matches it. Rechecks the grant and the owner,
 * since either can change while the transcript is fetched. An existing
 * recording is never written; a different owner is only logged.
 */
export const commit = internalMutation({
  args: {
    eventId: v.id("fathomWebhookEvents"),
    data: recordingInput,
    transcriptStorageId: v.optional(v.id("_storage")),
    transcriptLineCount: v.number(),
    evidence: v.object({
      links: v.array(
        v.object({
          meetingId: v.id("meetings"),
          method: v.union(v.literal("time_email"), v.literal("speaker_name")),
          // The person the evidence named: the meeting may be someone else's by the time this runs.
          leadId: v.optional(v.id("leads")),
        }),
      ),
      suggestions: v.array(v.id("meetings")),
      whole: v.boolean(),
      // No link, and more than one group of guests one after another.
      several: v.boolean(),
      // Two or more proven team members spoke and nobody else did.
      staffOnly: v.boolean(),
    }),
  },
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    if (!e?.grantId || !isOpen(e)) return false;
    const live = await liveGrant(ctx, e.grantId);
    if (!live) {
      await markFenced(ctx, e);
      return false;
    }
    const { grant, connection } = live;
    if ((await recorderVerdict(ctx, grant, a.data.recordedByEmail)) !== "own") {
      await discard(ctx, e);
      return false;
    }
    // A shared recording has a row per call under the same Fathom id.
    const existing = await ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_fathomRecordingId", (q) =>
        q.eq("tenantId", e.tenantId).eq("fathomRecordingId", a.data.fathomRecordingId),
      )
      .first();
    if (!existing && a.evidence.staffOnly && a.evidence.links.length === 0) {
      await dropAsInternal(ctx, e, {
        email: a.data.recordedByEmail,
        recordingStartAt: a.data.recordingStartAt,
        recordingEndAt: a.data.recordingEndAt,
        reason: "staff_only",
      });
      return false;
    }
    await ctx.db.patch("fathomWebhookEvents", e._id, {
      status: "processed",
      processedAt: Date.now(),
      error: undefined,
      nextAttemptAt: undefined,
    });
    if (existing) {
      if (existing.recordedByUserId !== grant.userId)
        log.info("fathom.recording.other_owner", {
          tenantId: e.tenantId,
          recordingId: existing._id,
          grantId: grant._id,
        });
      return false;
    }
    const { onlyInternal: _internal, meetingUrl: _url, ...data } = a.data;
    const now = Date.now();
    const expired = data.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000 <= now;
    // Stored unmatched first: `applyEvidence` is the one place that gives a
    // recording its meetings, here and when stored recordings are matched again.
    const recordingId = await ctx.db.insert("callRecordings", {
      tenantId: e.tenantId,
      recordedByUserId: grant.userId,
      ...data,
      transcriptStorageId: a.transcriptStorageId,
      transcriptLineCount: a.transcriptLineCount,
      ...(expired ? { transcriptDeletedAt: now } : {}),
      ...(a.transcriptStorageId
        ? { transcriptExpiresAt: data.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000 }
        : {}),
      matchStatus: "unmatched",
      rawEventId: e._id,
      createdAt: now,
    });
    if ((connection.lastOwnRecordingAt ?? 0) < data.recordingEndAt)
      await ctx.db.patch("fathomCloserConnections", connection._id, {
        lastOwnRecordingAt: data.recordingEndAt,
      });
    const outcome = await applyEvidence(
      ctx,
      recordingId,
      {
        links: a.evidence.links,
        suggestions: a.evidence.suggestions,
        whole: a.evidence.whole,
        several: a.evidence.several,
      },
      now,
    );
    log.info("fathom.recording.processed", {
      tenantId: e.tenantId,
      recordingId,
      matched: outcome !== "unmatched",
      outcome,
    });
    return true;
  },
});

/**
 * A processing attempt failed. Rate limits and outages retry within the
 * receipt's 7-day life; other errors retry up to eight times; a lost
 * authorization doesn't retry (reconnecting re-imports 90 days). The
 * retry's job id is kept so the sweep never schedules a second copy.
 */
export const fail = internalMutation({
  args: {
    eventId: v.id("fathomWebhookEvents"),
    retryMs: v.number(),
    retryable: v.boolean(),
    final: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    if (!e || !isOpen(e)) return null;
    const attempts = (e.attempts ?? 0) + 1;
    const now = Date.now();
    const canRetry =
      !a.final &&
      e.receivedAt + RECEIPT_LIFETIME_MS > now + a.retryMs &&
      (a.retryable || attempts < MAX_ATTEMPTS);
    if (!canRetry) {
      await ctx.db.patch("fathomWebhookEvents", e._id, {
        status: "failed",
        attempts,
        error: "Processing failed and won't be retried.",
        nextAttemptAt: undefined,
      });
      return null;
    }
    const processJobId = await ctx.scheduler.runAfter(a.retryMs, internal.fathom.ingest.process, {
      eventId: e._id,
    });
    await ctx.db.patch("fathomWebhookEvents", e._id, {
      status: "failed",
      attempts,
      error: "Processing failed. Retry scheduled.",
      nextAttemptAt: now + a.retryMs + STALE_AFTER_MS,
      processJobId,
    });
    return null;
  },
});

const lineMs = (timestamp: string) =>
  timestamp.split(":").reduce((n, part) => n * 60 + Number(part), 0) * 1000;

/** The evidence for a new recording, from its transcript and the closer's bookings around it. */
export function evidenceFor(
  context: MatchContext,
  recording: {
    recordingStartAt: number;
    recordingEndAt: number;
    inviteeEmails: string[];
    recordedByEmail?: string;
    recorderDisplayName?: string;
  },
  lines: TranscriptLine[],
) {
  const { speakers, turns } = summarizeSpeakers(
    lines.map((line) => ({ ...line, atMs: lineMs(line.timestamp) })),
  );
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
      (c) =>
        !linked.has(c.meetingId) &&
        c.scheduledAt >= recording.recordingStartAt &&
        c.scheduledAt <= recording.recordingEndAt,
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
          // People, not a stray word from an unnamed device.
          guest: guestFlags(speakers, staff).map((g, i) => g && speakers[i].words >= REAL_SPEECH_WORDS),
          bookingOffsetsMs: [],
        }) ?? [{ reason: "guests_change" }]
      ).some(
        (c) => c.reason === "guests_change",
      ),
    staffOnly: isStaffOnly(speakers, staff),
  };
}

async function gatherEvidence(
  ctx: ActionCtx,
  eventId: Id<"fathomWebhookEvents">,
  fields: ReturnType<typeof recordingFields>,
  lines: TranscriptLine[],
) {
  const context: MatchContext | null = await ctx.runQuery(internal.fathom.ingest.matchContext, {
    eventId,
    recordingStartAt: fields.recordingStartAt,
    recordingEndAt: fields.recordingEndAt,
  });
  if (!context) return { links: [], suggestions: [], whole: false, several: false, staffOnly: false };
  return evidenceFor(context, fields, lines);
}

type MatchContext = {
  candidates: Candidate<Id<"meetings">, Id<"leads">>[];
  overflow: boolean;
  staff: Staff;
};

/** The bookings a recording could belong to and who counts as staff, for one closer. */
export async function loadMatchContext(
  ctx: QueryCtx,
  a: { tenantId: Id<"tenants">; userId: Id<"users">; recordingStartAt: number; recordingEndAt: number },
): Promise<MatchContext | null> {
  const user = await ctx.db.get("users", a.userId);
  if (!user || user.tenantId !== a.tenantId) return null;
  const meetings = await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt", (q) =>
      q
        .eq("tenantId", a.tenantId)
        .eq("assignedCloserId", a.userId)
        .gte("scheduledAt", a.recordingStartAt - CANDIDATE_BEFORE_MS)
        .lte("scheduledAt", a.recordingEndAt + CANDIDATE_AFTER_MS),
    )
    .take(101);
  const candidates: MatchContext["candidates"] = [];
  for (const meeting of meetings.slice(0, 100)) {
    const candidate = await candidateFor(ctx, meeting);
    if (candidate) candidates.push(candidate);
  }
  return { candidates, overflow: meetings.length > 100, staff: await staffFor(ctx, user) };
}

/** A booking as evidence is compared with it: its person's names and confirmed emails. */
export async function candidateFor(
  ctx: QueryCtx,
  meeting: Doc<"meetings">,
): Promise<Candidate<Id<"meetings">, Id<"leads">> | null> {
  const deal = await ctx.db.get("opportunities", meeting.opportunityId);
  if (!deal || deal.tenantId !== meeting.tenantId) return null;
  const lead = await ctx.db.get("leads", deal.leadId);
  const identifiers = await ctx.db
    .query("leadIdentifiers")
    .withIndex("by_leadId", (q) => q.eq("leadId", deal.leadId))
    .take(50);
  const emails = [
    lead?.email,
    ...identifiers
      .filter((i) => i.type === "email" && i.confidence !== "suggested")
      .map((i) => i.value),
  ].flatMap((raw) => {
    const email = raw ? normalizeEmail(raw) : undefined;
    return email && !isPlaceholderEmail(email) ? [email] : [];
  });
  return {
    meetingId: meeting._id,
    leadId: deal.leadId,
    scheduledAt: meeting.scheduledAt,
    names: [meeting.leadName, lead?.fullName].filter((n): n is string => Boolean(n)),
    emails: [...new Set(emails)],
  };
}

/** The recorder and the tenant's active users, for telling staff from guests. */
export async function staffFor(ctx: QueryCtx, user: Doc<"users">): Promise<Staff> {
  const users = await ctx.db
    .query("users")
    .withIndex("by_tenantId_and_isActive", (q) => q.eq("tenantId", user.tenantId).eq("isActive", true))
    .take(500);
  return {
    recorderEmail: user.email,
    recorderNames: user.fullName ? [user.fullName] : [],
    users: users.map((u) => ({ email: u.email, ...(u.fullName ? { name: u.fullName } : {}) })),
  };
}

export const matchContext = internalQuery({
  args: {
    eventId: v.id("fathomWebhookEvents"),
    recordingStartAt: v.number(),
    recordingEndAt: v.number(),
  },
  returns: v.any(),
  handler: async (ctx, a): Promise<MatchContext | null> => {
    const e = await ctx.db.get("fathomWebhookEvents", a.eventId);
    const live = e?.grantId ? await liveGrant(ctx, e.grantId) : null;
    if (!live) return null;
    return loadMatchContext(ctx, {
      tenantId: live.grant.tenantId,
      userId: live.grant.userId,
      recordingStartAt: a.recordingStartAt,
      recordingEndAt: a.recordingEndAt,
    });
  },
});

export const process = internalAction({
  args: { eventId: v.id("fathomWebhookEvents") },
  returns: v.null(),
  handler: async (ctx, a) => {
    const e = await ctx.runQuery(internal.fathom.ingest.event, a);
    if (!e?.grantId || (e.status !== "pending" && e.status !== "failed")) return null;
    const grantId = e.grantId;
    let transcriptStorageId: Id<"_storage"> | undefined;
    try {
      const raw = e.payloadStorageId
        ? await (await ctx.storage.get(e.payloadStorageId))?.text()
        : e.payload;
      if (!raw) throw new Error("Fathom payload missing");
      const data = meetingSchema.parse(JSON.parse(raw));
      const fields = recordingFields(data);
      const target = await ctx.runMutation(internal.fathom.ingest.classify, {
        eventId: e._id,
        recorderEmail: fields.recordedByEmail,
        ...(fields.recorderDisplayName ? { recorderName: fields.recorderDisplayName } : {}),
        onlyInternal: fields.onlyInternal,
        recordingStartAt: fields.recordingStartAt,
        recordingEndAt: fields.recordingEndAt,
        title: fields.title,
      });
      if (!target) return null;
      // Fetch only what the payload left out, and nothing for a stored call.
      const already = await ctx.runQuery(internal.fathom.ingest.exists, {
        tenantId: e.tenantId,
        fathomRecordingId: data.recording_id,
      });
      // OAuth apps can't have summaries or transcripts included, so a null
      // may only mean "not included": fetch them per recording.
      // https://developers.fathom.ai/api-reference/recordings/get-summary and get-transcript.
      if (!already && data.default_summary == null) {
        const response = await grantFetch(
          ctx,
          grantId,
          `/recordings/${data.recording_id}/summary`,
          {},
          { heavy: true },
        );
        fields.summaryMarkdown =
          z.object({ summary: summarySchema.nullish() }).parse(await response.json()).summary
            ?.markdown_formatted ?? undefined;
      }
      let lines = data.transcript ? parseTranscript(data.transcript) : [];
      const expired = fields.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000 <= Date.now();
      if (!already && !expired && data.transcript == null) {
        const response = await grantFetch(
          ctx,
          grantId,
          `/recordings/${data.recording_id}/transcript`,
          {},
          { heavy: true },
        );
        const result = z.object({ transcript: z.unknown() }).parse(await response.json());
        lines = parseTranscript(result.transcript ?? []);
      }
      if (!already && !expired && lines.length)
        transcriptStorageId = await ctx.storage.store(
          new Blob([JSON.stringify(lines)], { type: "application/json" }),
        );
      // Who spoke decides which meetings this is. The names stay in this
      // action: only meeting ids and verdicts go to the mutation.
      const evidence = already
        ? { links: [], suggestions: [], whole: false, several: false, staffOnly: false }
        : await gatherEvidence(ctx, e._id, fields, lines);
      const used = await ctx.runMutation(internal.fathom.ingest.commit, {
        eventId: e._id,
        data: fields,
        transcriptStorageId,
        transcriptLineCount: lines.length,
        evidence,
      });
      if (!used && transcriptStorageId) await ctx.storage.delete(transcriptStorageId);
    } catch (error) {
      if (transcriptStorageId) await ctx.storage.delete(transcriptStorageId);
      if (error instanceof FathomRetry && error.status === undefined)
        // Magnus's own pacing asked to wait: routine during a history import.
        log.info("fathom.event.waiting", { tenantId: e.tenantId, eventId: e._id });
      else
        // Never log a validation error: it can contain transcript or invitee text.
        reportError(
          "fathom.event.failed",
          new Error(
            error instanceof FathomRetry || error instanceof FathomAuthLost
              ? error.message
              : "Fathom event processing failed",
          ),
          { tenantId: e.tenantId, eventId: e._id, integration: "fathom" },
        );
      await ctx.runMutation(internal.fathom.ingest.fail, {
        eventId: e._id,
        retryMs: error instanceof FathomRetry ? error.delayMs : 60_000,
        retryable: error instanceof FathomRetry,
        final: error instanceof FathomAuthLost,
      });
    }
    return null;
  },
});
