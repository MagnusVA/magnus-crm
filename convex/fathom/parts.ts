import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { headerFor, onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import { withdrawOpinions } from "../secondOpinion/trigger";
import { emitDomainEvent } from "../lib/domainEvents";
import { provenanceMetadata, WEB, type Provenance } from "../lib/outcomeCores";
import { onRecordingMatched } from "./matchHooks";
import { decidedByPerson, HUMAN_DECISION } from "./rules";
import { isPart, partReady, splitEpoch, splitMode } from "./slices";

export { isPart, partReady, sliceServed, splitEpoch } from "./slices";

/**
 * A recording's meetings (docs/plans/fathom-shared-recordings.md).
 *
 * A recording that is one call with one booked person keeps its meeting on
 * its own row, as it always has. Any other recording is a "source": it has no
 * `meetingId`, and each meeting it belongs to gets a "part" row. A part has a
 * transcript only once its range of the source is verified, by the three
 * models agreeing or by a person, so whatever reads a recording by meeting
 * reads one prospect or nothing.
 *
 * Only this file creates, verifies and retires parts.
 */
const TRANSCRIPT_DAYS = 90;
export const MAX_SUGGESTED = 8;
const MAX_REJECTED = 16;
const MAX_JOBS_PER_REVISION = 10;

type AutoMethod = "time_email" | "speaker_name";
export type EvidenceProposal = {
  /** `leadId`: the person the evidence named, checked again against the meeting when it is applied. */
  links: { meetingId: Id<"meetings">; method: AutoMethod; leadId?: Id<"leads"> }[];
  suggestions: Id<"meetings">[];
  /** The transcript shows one call with one identified person. */
  whole: boolean;
  /** The transcript shows more than one group of guests, one after another. */
  several?: boolean;
};


/** The live parts of a source, in the order of their meetings' links. */
export async function partsOf(ctx: QueryCtx | MutationCtx, sourceId: Id<"callRecordings">) {
  // Retired parts keep their source: only the live ones count against the limit.
  const rows = await ctx.db
    .query("callRecordings")
    .withIndex("by_sourceRecordingId_and_matchStatus", (q) =>
      q.eq("sourceRecordingId", sourceId).eq("matchStatus", "matched"),
    )
    .take(200);
  return rows.filter((row) => row.meetingId !== undefined);
}

/** The person a meeting is with now. Evidence about someone else no longer points at it. */
export async function leadOfMeeting(ctx: QueryCtx | MutationCtx, meeting: Doc<"meetings">) {
  const deal = await ctx.db.get("opportunities", meeting.opportunityId);
  return deal && deal.tenantId === meeting.tenantId ? deal.leadId : null;
}

async function occupant(ctx: QueryCtx | MutationCtx, meetingId: Id<"meetings">) {
  return await ctx.db
    .query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
    .first();
}

/** A meeting the recording's closer could have held: theirs, in this tenant. */
async function ownMeeting(
  ctx: QueryCtx | MutationCtx,
  recording: Doc<"callRecordings">,
  meetingId: Id<"meetings">,
) {
  const meeting = await ctx.db.get("meetings", meetingId);
  return meeting &&
    meeting.tenantId === recording.tenantId &&
    meeting.assignedCloserId === recording.recordedByUserId
    ? meeting
    : null;
}

/** The closer's other bookings, of any status, scheduled while the recording ran. */
export async function otherBookingsDuring(
  ctx: QueryCtx | MutationCtx,
  recording: Pick<Doc<"callRecordings">, "tenantId" | "recordedByUserId" | "recordingStartAt" | "recordingEndAt">,
  except: Id<"meetings">[],
): Promise<number> {
  const userId = recording.recordedByUserId;
  if (!userId) return 0;
  const rows = await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt", (q) =>
      q
        .eq("tenantId", recording.tenantId)
        .eq("assignedCloserId", userId)
        .gte("scheduledAt", recording.recordingStartAt)
        .lte("scheduledAt", recording.recordingEndAt),
    )
    .take(20);
  return rows.filter((m) => !except.includes(m._id)).length;
}

async function emitMatched(
  ctx: MutationCtx,
  args: {
    tenantId: Id<"tenants">;
    meetingId: Id<"meetings">;
    recordingId: Id<"callRecordings">;
    actorUserId?: Id<"users">;
    provenance?: Provenance;
  },
) {
  await emitDomainEvent(ctx, {
    tenantId: args.tenantId,
    entityType: "meeting",
    entityId: args.meetingId,
    eventType: "meeting.recording_matched",
    source: "system",
    actorUserId: args.actorUserId,
    metadata: {
      recordingId: args.recordingId,
      ...provenanceMetadata(args.provenance ?? WEB),
    },
  });
}

/** The match event, then the readers that wait for a recording with content. */
export async function recordMatch(
  ctx: MutationCtx,
  args: {
    tenantId: Id<"tenants">;
    meetingId: Id<"meetings">;
    recordingId: Id<"callRecordings">;
    actorUserId?: Id<"users">;
    provenance?: Provenance;
  },
) {
  await emitMatched(ctx, args);
  await onRecordingMatched(ctx, args);
}

async function insertPart(
  ctx: MutationCtx,
  source: Doc<"callRecordings">,
  link: {
    meetingId: Id<"meetings">;
    method: NonNullable<Doc<"callRecordings">["matchMethod"]>;
    matchedByUserId?: Id<"users">;
    matchedAt?: number;
  },
  now: number,
): Promise<Id<"callRecordings">> {
  return await ctx.db.insert("callRecordings", {
    tenantId: source.tenantId,
    recordedByUserId: source.recordedByUserId,
    recordedByEmail: source.recordedByEmail,
    recorderDisplayName: source.recorderDisplayName,
    fathomRecordingId: source.fathomRecordingId,
    // No link to the video: it shows every call in the source.
    url: "",
    shareUrl: "",
    title: source.title,
    recordingStartAt: source.recordingStartAt,
    recordingEndAt: source.recordingEndAt,
    // A part keeps no invitee list: the source's names every prospect.
    inviteeEmails: [],
    meetingId: link.meetingId,
    matchStatus: "matched",
    matchMethod: link.method,
    matchedAt: link.matchedAt ?? now,
    matchedByUserId: link.matchedByUserId,
    sourceRecordingId: source._id,
    createdAt: now,
  });
}

/** Takes a part off its meeting for good: its lines, and everything read from them, go. */
export async function retirePart(ctx: MutationCtx, part: Doc<"callRecordings">, now: number) {
  if (!isPart(part)) throw new Error("Only a part can be retired");
  await onRecordingUnmatchedForInsights(ctx, { recordingId: part._id });
  if (part.meetingId) await withdrawOpinions(ctx, { meetingId: part.meetingId, recordingId: part._id });
  if (part.transcriptStorageId) await ctx.storage.delete(part.transcriptStorageId);
  await ctx.db.patch("callRecordings", part._id, {
    meetingId: undefined,
    matchStatus: "ignored",
    transcriptStorageId: undefined,
    transcriptExpiresAt: undefined,
    transcriptDeletedAt: now,
    slice: undefined,
  });
  // Scheduled here, not through the hook that swallows a failure: this row
  // has no expiry left for a later sweep to find, so if the purge can't be
  // queued the part isn't retired either.
  if (await headerFor(ctx, part._id))
    await ctx.scheduler.runAfter(0, internal.callInsights.maintenance.purgeRecording, { recordingId: part._id });
}


/**
 * Asks for a source's split to be checked: by the three models when that is
 * on, and by a person whenever the models' answer won't be used.
 */
export async function requestSplit(ctx: MutationCtx, sourceId: Id<"callRecordings">, now: number) {
  const source = await ctx.db.get("callRecordings", sourceId);
  if (!source || isPart(source)) return;
  const parts = await partsOf(ctx, sourceId);
  const waiting = parts.filter((part) => !partReady(part));
  if (waiting.length === 0) {
    await ctx.db.patch("callRecordings", sourceId, { reviewState: undefined, reviewReason: undefined });
    return;
  }
  const tenant = await ctx.db.get("tenants", source.tenantId);
  const mode = splitMode(tenant);
  const manualExists = parts.some((part) => part.slice?.verifiedBy === "manual");
  // The models split a recording as a whole: one that already has a checked
  // call and gains another goes to a person.
  const canRun =
    mode !== "manual" &&
    !manualExists &&
    waiting.length === parts.length &&
    source.transcriptStorageId !== undefined;
  const revision = source.partsRevision ?? 0;
  const jobs = canRun
    ? await ctx.db
        .query("fathomSplitJobs")
        .withIndex("by_recordingId_and_partsRevision", (q) =>
          q.eq("recordingId", sourceId).eq("partsRevision", revision),
        )
        .take(MAX_JOBS_PER_REVISION)
    : [];
  // One check per state of the recording, per mode: a trial run doesn't stand in for a real one.
  const mine = jobs.find((job) => job.mode === mode && job.epoch === splitEpoch(tenant));
  const willRun = canRun && !mine && jobs.length < MAX_JOBS_PER_REVISION;
  const pending = willRun || mine?.status === "queued" || mine?.status === "running";
  // Out of review only while a check that will be used is on its way. A check
  // that already ended without an answer keeps the reason it gave.
  if (mode === "auto" && canRun && pending)
    await ctx.db.patch("callRecordings", sourceId, { reviewState: undefined, reviewReason: undefined });
  else if (canRun && mine && source.reviewState === "needs_review" && source.reviewReason !== undefined) {
    // Already waiting for a person, for the reason that check gave.
  } else
    await ctx.db.patch("callRecordings", sourceId, {
      reviewState: "needs_review",
      reviewReason: manualExists ? "manual_split_exists" : "split_needed",
    });
  if (!willRun) return;
  const jobId = await ctx.db.insert("fathomSplitJobs", {
    tenantId: source.tenantId,
    recordingId: sourceId,
    partsRevision: revision,
    epoch: splitEpoch(tenant),
    mode,
    status: "queued",
    attempts: 0,
    votes: [],
    spentMicroUsd: 0,
    createdAt: now,
  });
  await ctx.scheduler.runAfter(0, internal.fathom.split.run, { jobId });
}

/**
 * Applies evidence to a stored recording nobody has decided on. One link with
 * a transcript that shows one call matches the recording itself; anything
 * else makes it a source with a part per link. Time-only candidates, an
 * occupied meeting and a meeting a person refused become suggestions.
 */
export async function applyEvidence(
  ctx: MutationCtx,
  recordingId: Id<"callRecordings">,
  proposal: EvidenceProposal,
  now: number,
): Promise<"single" | "shared" | "unmatched" | "untouched"> {
  const recording = await ctx.db.get("callRecordings", recordingId);
  if (
    !recording ||
    isPart(recording) ||
    recording.matchStatus !== "unmatched" ||
    decidedByPerson(recording)
  )
    return "untouched";
  const rejected = new Set(recording.rejectedMeetingIds ?? []);
  const links: EvidenceProposal["links"] = [];
  const suggestions: Id<"meetings">[] = [];
  for (const link of proposal.links) {
    if (rejected.has(link.meetingId) || links.some((l) => l.meetingId === link.meetingId)) continue;
    const meeting = await ownMeeting(ctx, recording, link.meetingId);
    if (!meeting) continue;
    // The meeting went to another person since the evidence was read: it names the old one.
    if (link.leadId !== undefined && (await leadOfMeeting(ctx, meeting)) !== link.leadId) continue;
    // A meeting holds one recording: evidence for a taken meeting is only a hint.
    if (await occupant(ctx, link.meetingId)) suggestions.push(link.meetingId);
    else links.push(link);
  }
  for (const meetingId of proposal.suggestions) {
    if (rejected.has(meetingId) || suggestions.includes(meetingId)) continue;
    if (links.some((l) => l.meetingId === meetingId)) continue;
    if (await ownMeeting(ctx, recording, meetingId)) suggestions.push(meetingId);
  }
  const suggestedMeetingIds = suggestions.length ? suggestions.slice(0, MAX_SUGGESTED) : undefined;

  if (links.length === 0) {
    // Several groups of guests and nobody identified: a person splits it, and
    // attaching it to one meeting never makes the whole of it that meeting's.
    // The same when its evidence named a meeting that is already taken: the
    // recording still isn't known to be one call.
    const severalCalls = proposal.several || (proposal.links.length > 0 && !proposal.whole);
    await ctx.db.patch("callRecordings", recordingId, {
      suggestedMeetingIds,
      ...(severalCalls ? { scope: "shared" as const } : {}),
    });
    return "unmatched";
  }
  const single =
    links.length === 1 &&
    proposal.whole &&
    recording.scope !== "shared" &&
    (await otherBookingsDuring(ctx, recording, [links[0].meetingId])) === 0;
  if (single) {
    await ctx.db.patch("callRecordings", recordingId, {
      meetingId: links[0].meetingId,
      matchStatus: "matched",
      matchMethod: links[0].method,
      matchedAt: now,
      scope: "single",
      suggestedMeetingIds,
      // A person's choice made on the unmatched recording is refused, not applied over this.
      partsRevision: (recording.partsRevision ?? 0) + 1,
    });
    await recordMatch(ctx, {
      tenantId: recording.tenantId,
      meetingId: links[0].meetingId,
      recordingId,
    });
    return "single";
  }
  await ctx.db.patch("callRecordings", recordingId, {
    matchStatus: "matched",
    matchedAt: now,
    scope: "shared",
    partsRevision: (recording.partsRevision ?? 0) + 1,
    suggestedMeetingIds,
  });
  for (const link of links) {
    const partId = await insertPart(ctx, recording, link, now);
    // The meeting has a recording from now on; its lines wait for the split.
    await emitMatched(ctx, { tenantId: recording.tenantId, meetingId: link.meetingId, recordingId: partId });
  }
  await requestSplit(ctx, recordingId, now);
  return "shared";
}

export type VerifiedRange = {
  startLine: number;
  endLineExclusive: number;
  startMs: number;
  endMs: number;
  /** Lines inside the range left out of the part: a stray word from someone else. */
  omitLines?: number[];
  storageId: Id<"_storage">;
  lineCount: number;
};

function sliceFields(
  source: Doc<"callRecordings">,
  range: VerifiedRange,
  verified: { by: "consensus" | "manual"; userId?: Id<"users">; epoch?: number },
) {
  return {
    transcriptStorageId: range.storageId,
    transcriptLineCount: range.lineCount,
    transcriptLanguage: source.transcriptLanguage,
    // A part's lines live exactly as long as the source's.
    transcriptExpiresAt:
      source.transcriptExpiresAt ?? source.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000,
    transcriptDeletedAt: undefined,
    // The part's own clock, so duration and attendance are measured on this call.
    recordingStartAt: source.recordingStartAt + range.startMs,
    recordingEndAt: source.recordingStartAt + range.endMs,
    slice: {
      startLine: range.startLine,
      endLineExclusive: range.endLineExclusive,
      startMs: range.startMs,
      endMs: range.endMs,
      ...(range.omitLines?.length ? { omitLines: range.omitLines } : {}),
      verifiedBy: verified.by,
      ...(verified.userId ? { verifiedByUserId: verified.userId } : {}),
      ...(verified.epoch !== undefined ? { epoch: verified.epoch } : {}),
    },
  };
}

/** A source whose transcript is still there to cut from. */
const readable = (source: Doc<"callRecordings">, now: number) =>
  source.transcriptStorageId !== undefined &&
  source.transcriptDeletedAt === undefined &&
  (source.transcriptExpiresAt ?? source.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000) > now;

const overlaps = (ranges: { startLine: number; endLineExclusive: number }[]) => {
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine);
  return sorted.some(
    (r, i) => r.startLine >= r.endLineExclusive || (i > 0 && r.startLine < sorted[i - 1].endLineExclusive),
  );
};

/**
 * Gives waiting parts the ranges the three models agreed on. False, with
 * nothing written, when the source changed since the job read it, a person
 * has split it by hand, or a range is unusable; the caller deletes its files.
 */
export async function installConsensus(
  ctx: MutationCtx,
  args: {
    sourceId: Id<"callRecordings">;
    expectedRevision: number;
    epoch: number;
    /** `leadId`: the person whose lines the range holds. */
    ranges: (VerifiedRange & { partId: Id<"callRecordings">; leadId: Id<"leads"> })[];
  },
  now: number,
): Promise<boolean> {
  const source = await ctx.db.get("callRecordings", args.sourceId);
  if (!source || isPart(source) || (source.partsRevision ?? 0) !== args.expectedRevision) return false;
  // The transcript expired or was removed while the job ran: its copies aren't kept.
  if (!readable(source, now)) return false;
  const tenant = await ctx.db.get("tenants", source.tenantId);
  if (splitMode(tenant) !== "auto" || splitEpoch(tenant) !== args.epoch) return false;
  const parts = await partsOf(ctx, args.sourceId);
  if (parts.some((part) => part.slice?.verifiedBy === "manual")) return false;
  const lineCount = source.transcriptLineCount ?? 0;
  if (overlaps(args.ranges) || args.ranges.some((r) => r.startLine < 0 || r.endLineExclusive > lineCount))
    return false;
  const byId = new Map(parts.map((part) => [part._id, part]));
  if (args.ranges.some((r) => !byId.has(r.partId) || partReady(byId.get(r.partId)!))) return false;
  // A meeting that moved to another person since the job read it would get the first person's lines.
  for (const range of args.ranges) {
    const meeting = await ctx.db.get("meetings", byId.get(range.partId)!.meetingId!);
    if (!meeting || (await leadOfMeeting(ctx, meeting)) !== range.leadId) return false;
  }
  for (const { leadId: _leadId, partId, ...range } of args.ranges) {
    const part = byId.get(partId)!;
    await ctx.db.patch(
      "callRecordings",
      part._id,
      sliceFields(source, range, { by: "consensus", epoch: args.epoch }),
    );
    await onRecordingMatched(ctx, { meetingId: part.meetingId!, recordingId: part._id });
  }
  await ctx.db.patch("callRecordings", source._id, {
    partsRevision: args.expectedRevision + 1,
  });
  await requestSplit(ctx, source._id, now);
  return true;
}

/**
 * A person's split of a source: these parts replace every part it had.
 * Throws nothing and writes nothing when the source changed since the dialog
 * loaded it or a meeting is taken; the caller deletes its files and says why.
 */
export async function replaceParts(
  ctx: MutationCtx,
  args: {
    sourceId: Id<"callRecordings">;
    expectedRevision: number;
    userId: Id<"users">;
    parts: (VerifiedRange & { meetingId: Id<"meetings"> })[];
    provenance?: Provenance;
  },
  now: number,
): Promise<"saved" | "stale" | "meeting_taken" | "invalid"> {
  const source = await ctx.db.get("callRecordings", args.sourceId);
  if (!source || isPart(source)) return "invalid";
  if ((source.partsRevision ?? 0) !== args.expectedRevision) return "stale";
  // Lines of a transcript that expired or was removed while the dialog was open aren't kept.
  if (args.parts.length > 0 && !readable(source, now)) return "invalid";
  const lineCount = source.transcriptLineCount ?? 0;
  const meetingIds = args.parts.map((part) => part.meetingId);
  if (
    overlaps(args.parts) ||
    new Set(meetingIds).size !== meetingIds.length ||
    args.parts.some((r) => r.startLine < 0 || r.endLineExclusive > lineCount)
  )
    return "invalid";
  const old = await partsOf(ctx, args.sourceId);
  for (const meetingId of meetingIds) {
    const taken = await occupant(ctx, meetingId);
    // The meeting's own recording is this one, as a part or as the whole: it stays this one's.
    if (taken && taken._id !== source._id && taken.sourceRecordingId !== source._id) return "meeting_taken";
  }
  for (const part of old) await retirePart(ctx, part, now);
  if (source.meetingId) {
    await onRecordingUnmatchedForInsights(ctx, { recordingId: source._id });
    await withdrawOpinions(ctx, { meetingId: source.meetingId, recordingId: source._id });
  }
  const dropped = [source.meetingId, ...old.map((part) => part.meetingId)].filter(
    (id): id is Id<"meetings"> => id !== undefined && !meetingIds.includes(id),
  );
  await ctx.db.patch("callRecordings", source._id, {
    meetingId: undefined,
    matchStatus: args.parts.length ? "matched" : "unmatched",
    matchMethod: undefined,
    matchedAt: now,
    matchedByUserId: args.userId,
    ...HUMAN_DECISION,
    scope: "shared",
    partsRevision: args.expectedRevision + 1,
    reviewState: undefined,
    reviewReason: undefined,
    suggestedMeetingIds: undefined,
    rejectedMeetingIds: [...new Set([...(source.rejectedMeetingIds ?? []), ...dropped])].slice(-MAX_REJECTED),
  });
  for (const part of args.parts) {
    const partId = await insertPart(
      ctx,
      source,
      { meetingId: part.meetingId, method: "manual", matchedByUserId: args.userId },
      now,
    );
    await ctx.db.patch(
      "callRecordings",
      partId,
      sliceFields(source, part, { by: "manual", userId: args.userId }),
    );
    await recordMatch(ctx, {
      tenantId: source.tenantId,
      meetingId: part.meetingId,
      recordingId: partId,
      actorUserId: args.userId,
      provenance: args.provenance,
    });
  }
  return "saved";
}

/**
 * Turns a recording matched as one call into a source, when its transcript
 * shows a second caller. Its meeting keeps a part; what was read from the
 * whole transcript comes off.
 */
export async function demoteToShared(ctx: MutationCtx, recordingId: Id<"callRecordings">, now: number) {
  const recording = await ctx.db.get("callRecordings", recordingId);
  if (!recording || isPart(recording) || !recording.meetingId || recording.matchStatus !== "matched")
    return false;
  await onRecordingUnmatchedForInsights(ctx, { recordingId });
  await withdrawOpinions(ctx, { meetingId: recording.meetingId, recordingId });
  await insertPart(
    ctx,
    recording,
    {
      meetingId: recording.meetingId,
      method: recording.matchMethod ?? "time_only",
      matchedByUserId: recording.matchedByUserId,
      matchedAt: recording.matchedAt,
    },
    now,
  );
  await ctx.db.patch("callRecordings", recordingId, {
    meetingId: undefined,
    matchMethod: undefined,
    scope: "shared",
    partsRevision: (recording.partsRevision ?? 0) + 1,
  });
  await requestSplit(ctx, recordingId, now);
  return true;
}

/**
 * Adds a meeting to a source as a waiting part: a person says this recording
 * holds that meeting's call, and its start and end still need checking.
 */
export async function addWaitingPart(
  ctx: MutationCtx,
  source: Doc<"callRecordings">,
  link: { meetingId: Id<"meetings">; userId: Id<"users">; provenance?: Provenance },
  now: number,
) {
  const partId = await insertPart(
    ctx,
    source,
    { meetingId: link.meetingId, method: "manual", matchedByUserId: link.userId },
    now,
  );
  await ctx.db.patch("callRecordings", source._id, {
    matchStatus: "matched",
    matchedAt: now,
    ...HUMAN_DECISION,
    scope: "shared",
    partsRevision: (source.partsRevision ?? 0) + 1,
    suggestedMeetingIds: (source.suggestedMeetingIds ?? []).filter((id) => id !== link.meetingId),
  });
  await emitMatched(ctx, {
    tenantId: source.tenantId,
    meetingId: link.meetingId,
    recordingId: partId,
    actorUserId: link.userId,
    provenance: link.provenance,
  });
  await requestSplit(ctx, source._id, now);
}

/**
 * Takes a verified part's lines back and leaves its meeting a fresh waiting
 * part. A new row, so nothing read from the old lines can be shown, reused or
 * mistaken for a reading of the next split.
 */
export async function resetPart(ctx: MutationCtx, part: Doc<"callRecordings">, now: number) {
  const source = part.sourceRecordingId ? await ctx.db.get("callRecordings", part.sourceRecordingId) : null;
  const meetingId = part.meetingId;
  await retirePart(ctx, part, now);
  if (!source || !meetingId) return;
  await insertPart(
    ctx,
    source,
    {
      meetingId,
      method: part.matchMethod ?? "manual",
      matchedByUserId: part.matchedByUserId,
      matchedAt: part.matchedAt,
    },
    now,
  );
}

/** Remembers that a person took this meeting off the recording. */
export function withRejected(recording: Doc<"callRecordings">, meetingId: Id<"meetings">) {
  return [...new Set([...(recording.rejectedMeetingIds ?? []), meetingId])].slice(-MAX_REJECTED);
}
