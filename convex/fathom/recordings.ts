import { v } from "convex/values";
import {
  query,
  mutation,
  internalQuery,
  type QueryCtx,
  type MutationCtx,
} from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { requireTenantUser } from "../requireTenantUser";
import type { CrmRole } from "../lib/roleMapping";
import { rejectRequest } from "../lib/observability/errors";
import { WEB, type Provenance } from "../lib/outcomeCores";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { actionItem, matchMethod, meetingStatus } from "./validators";
import { onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import {
  addWaitingPart,
  isPart,
  partsOf,
  recordMatch,
  requestSplit,
  retirePart,
  sliceServed,
  withRejected,
} from "./parts";
import { HUMAN_DECISION } from "./rules";
import { mayWithdraw } from "./withdraw";


export type RecordingActor = {
  tenantId: Id<"tenants">;
  userId: Id<"users">;
  role: CrmRole;
};
export const recordingView = v.object({
  recordingId: v.id("callRecordings"),
  meetingId: v.optional(v.id("meetings")),
  title: v.string(),
  url: v.string(),
  recordedAt: v.number(),
  minutes: v.number(),
  summary: v.optional(v.string()),
  actionItems: v.array(actionItem),
  matchMethod: v.optional(matchMethod),
  transcriptPageCount: v.number(),
  transcriptDeletedAt: v.optional(v.number()),
  recordedByUserId: v.optional(v.id("users")),
  // This prospect's part of a recording that holds several calls. "waiting"
  // until its start and end are checked: the meeting has a recording, but
  // nothing of it can be read yet.
  part: v.optional(v.union(v.literal("waiting"), v.literal("ready"))),
  // The longer recording a part was cut from, for whoever may open it to
  // change the split: the closer who recorded it, or an admin.
  sourceRecordingId: v.optional(v.id("callRecordings")),
  // The state of that recording's calls, so a decision made from the meeting
  // card is checked against it even when the recording itself can't be loaded.
  sourcePartsRevision: v.optional(v.number()),
  // Magnus linked it alone and this viewer, the recorder or an admin, may take
  // it off with "Not this call". The revision the card checks it against.
  withdraw: v.optional(v.object({ expectedRevision: v.number() })),
});
export function toRecordingView(
  row: Doc<"callRecordings">,
  tenant: Doc<"tenants"> | null = null,
  viewer?: Pick<RecordingActor, "userId" | "role">,
  source: Doc<"callRecordings"> | null = null,
) {
  // Only they can open the longer recording: `review.access` turns anyone else away.
  const maySplit =
    viewer !== undefined &&
    (viewer.role === "tenant_master" || viewer.role === "tenant_admin" || row.recordedByUserId === viewer.userId);
  // A recording of several calls never shows its lines, its summary or its
  // action items whole: they name every prospect on it.
  const shared = !isPart(row) && row.scope === "shared";
  const served = isPart(row) ? sliceServed(row, tenant) : !shared;
  return {
    recordingId: row._id,
    meetingId: row.meetingId,
    title: row.title,
    url: row.shareUrl || row.url,
    recordedAt: row.recordingStartAt,
    minutes: Math.max(0, (row.recordingEndAt - row.recordingStartAt) / 60_000),
    summary: shared || isPart(row) ? undefined : row.summaryMarkdown,
    actionItems: shared || isPart(row) ? [] : (row.actionItems ?? []),
    matchMethod: row.matchMethod,
    transcriptPageCount: served && row.transcriptStorageId
      ? Math.ceil((row.transcriptLineCount ?? 0) / 100)
      : 0,
    transcriptDeletedAt: row.transcriptDeletedAt,
    recordedByUserId: row.recordedByUserId,
    ...(isPart(row)
      ? {
          part: served ? ("ready" as const) : ("waiting" as const),
          ...(maySplit ? { sourceRecordingId: row.sourceRecordingId } : {}),
          ...(maySplit && source ? { sourcePartsRevision: source.partsRevision ?? 0 } : {}),
        }
      : {}),
    ...(viewer && row.meetingId && mayWithdraw(row, viewer)
      ? { withdraw: { expectedRevision: row.partsRevision ?? 0 } }
      : {}),
  };
}
export type RecordingView = ReturnType<typeof toRecordingView>;

export async function requireRecordingMeeting(
  ctx: QueryCtx | MutationCtx,
  actor: RecordingActor,
  meetingId: Id<"meetings">,
) {
  const meeting = await ctx.db.get("meetings", meetingId);
  if (
    !meeting ||
    meeting.tenantId !== actor.tenantId ||
    actor.role === "lead_generator" ||
    (actor.role === "closer" && meeting.assignedCloserId !== actor.userId)
  ) {
    throw rejectRequest(
      "fathom.meeting_forbidden",
      "You cannot access this meeting.",
    );
  }
  return meeting;
}
/** Internal read core. Authorizes the meeting before returning any recording content. Pages contain 100 lines. */
export async function getRecordingForMeeting(
  ctx: QueryCtx | MutationCtx,
  actor: RecordingActor,
  meetingId: Id<"meetings">,
): Promise<RecordingView | null> {
  await requireRecordingMeeting(ctx, actor, meetingId);
  const row = await ctx.db
    .query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
    .first();
  if (!row || row.tenantId !== actor.tenantId || row.matchStatus !== "matched") return null;
  return toRecordingView(
    row,
    await ctx.db.get("tenants", actor.tenantId),
    actor,
    row.sourceRecordingId ? await ctx.db.get("callRecordings", row.sourceRecordingId) : null,
  );
}
export const attachArgs = {
  recordingId: v.id("callRecordings"),
  meetingId: v.optional(v.id("meetings")),
  notASalesCall: v.optional(v.boolean()),
  // Only from the split dialog's "It's all one call": the person looked at
  // who spoke and says the whole recording is this one meeting.
  wholeRecording: v.optional(v.boolean()),
  // From a dialog that showed the recording's calls: the decision is refused
  // when they changed since, so it never removes a call the person didn't see.
  expectedRevision: v.optional(v.number()),
};
export type AttachArgs = {
  recordingId: Id<"callRecordings">;
  meetingId?: Id<"meetings">;
  notASalesCall?: boolean;
  wholeRecording?: boolean;
  expectedRevision?: number;
};
/**
 * Mutation core for the web UI and MCP. A closer may only resolve their own
 * unmatched recording. `provenance` tags the `meeting.recording_matched`
 * event of a manual match.
 */
export async function attachRecordingCore(
  ctx: MutationCtx,
  actor: RecordingActor,
  args: AttachArgs,
  provenance: Provenance = WEB,
): Promise<null> {
  if (Boolean(args.meetingId) === Boolean(args.notASalesCall))
    throw rejectRequest(
      "fathom.invalid_assignment",
      "Choose a meeting or Not a sales call.",
    );
  const row = await ctx.db.get("callRecordings", args.recordingId);
  const admin = actor.role === "tenant_master" || actor.role === "tenant_admin";
  // A closer resolves their own recordings: an unmatched one, one whose calls
  // still need checking, and a call cut from a longer recording.
  const open =
    row !== null &&
    (row.matchStatus === "unmatched" ||
      row.reviewState === "needs_review" ||
      row.scope === "shared" ||
      isPart(row));
  if (
    !row ||
    row.tenantId !== actor.tenantId ||
    (!admin &&
      (actor.role !== "closer" || row.recordedByUserId !== actor.userId || !open))
  ) {
    throw rejectRequest(
      "fathom.recording_forbidden",
      "You cannot assign this recording.",
    );
  }
  const now = Date.now();
  if (isPart(row)) {
    // A part is one prospect's lines. It can leave its meeting; a different
    // meeting for those lines is a new split of the source.
    if (!args.notASalesCall)
      throw rejectRequest(
        "fathom.part_fixed",
        "This is one call from a longer recording. Open the recording to change which meeting each call belongs to.",
      );
    const source = await ctx.db.get("callRecordings", row.sourceRecordingId!);
    if (row.matchStatus !== "matched" || !row.meetingId || !source) return null;
    await retirePart(ctx, row, now);
    await ctx.db.patch("callRecordings", source._id, {
      partsRevision: (source.partsRevision ?? 0) + 1,
      rejectedMeetingIds: withRejected(source, row.meetingId),
      matchedByUserId: actor.userId,
      // A part carries its source's mark.
      ...HUMAN_DECISION,
      ...((await partsOf(ctx, source._id)).length === 0 ? { matchStatus: "unmatched" as const } : {}),
    });
    await requestSplit(ctx, source._id, now);
    return null;
  }
  if (args.expectedRevision !== undefined && (row.partsRevision ?? 0) !== args.expectedRevision)
    throw rejectRequest(
      "fathom.split_stale",
      "This recording changed since you opened it. Close this and open it again.",
    );
  const parts = await partsOf(ctx, row._id);
  const revision = (row.partsRevision ?? 0) + 1;
  // Nothing was linked before this decision, so `desk.reopen` can put it back exactly.
  const decidedFrom =
    row.matchStatus === "unmatched" && parts.length === 0
      ? {
          revision,
          scope: row.scope,
          suggestedMeetingIds: row.suggestedMeetingIds,
          rejectedMeetingIds: row.rejectedMeetingIds,
          matchedByUserId: row.matchedByUserId,
        }
      : undefined;
  if (args.notASalesCall) {
    for (const part of parts) await retirePart(ctx, part, now);
    await ctx.db.patch("callRecordings", row._id, {
      meetingId: undefined,
      matchStatus: "ignored",
      matchMethod: "manual",
      matchedByUserId: actor.userId,
      ...HUMAN_DECISION,
      matchedAt: now,
      reviewState: undefined,
      reviewReason: undefined,
      suggestedMeetingIds: undefined,
      // Every decision about the whole recording moves it on, so a dialog opened before it can't save over it.
      partsRevision: revision,
      decidedFrom,
      ...(row.meetingId ? { rejectedMeetingIds: withRejected(row, row.meetingId) } : {}),
    });
    // Call insights stops counting the call. Non-throwing: for a recording
    // Call insights never read this is one indexed read and nothing else.
    await onRecordingUnmatchedForInsights(ctx, { recordingId: row._id });
    return null;
  }
  const meetingId = args.meetingId!;
  await requireRecordingMeeting(ctx, actor, meetingId);
  const existing = await ctx.db
    .query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
    .first();
  if (existing && existing._id !== row._id && existing.sourceRecordingId !== row._id)
    throw rejectRequest(
      "fathom.meeting_has_recording",
      "This meeting already has a recording. Reassign it first.",
    );
  if (row.meetingId === meetingId && row.matchStatus === "matched") return null;
  // A recording that holds several calls gains this meeting as one of them,
  // waiting for its start and end. Only "It's all one call" makes the whole
  // of such a recording one meeting's.
  if (row.scope === "shared" && !args.wholeRecording) {
    if (parts.some((part) => part.meetingId === meetingId)) return null;
    // `addWaitingPart` sets the mark and keeps the recording in the split lane.
    await ctx.db.patch("callRecordings", row._id, { matchedByUserId: actor.userId });
    await addWaitingPart(ctx, row, { meetingId, userId: actor.userId, provenance }, now);
    return null;
  }
  // A person says the whole recording is this one meeting: any parts go, and
  // the recording itself carries the meeting again.
  let rejectedMeetingIds = row.rejectedMeetingIds;
  for (const part of parts) {
    if (part.meetingId !== meetingId)
      rejectedMeetingIds = withRejected({ ...row, rejectedMeetingIds }, part.meetingId!);
    await retirePart(ctx, part, now);
  }
  await ctx.db.patch("callRecordings", row._id, {
    meetingId,
    matchStatus: "matched",
    matchMethod: "manual",
    matchedAt: now,
    matchedByUserId: actor.userId,
    ...HUMAN_DECISION,
    scope: "single",
    reviewState: undefined,
    reviewReason: undefined,
    suggestedMeetingIds: undefined,
    rejectedMeetingIds,
    partsRevision: revision,
    decidedFrom,
  });
  await recordMatch(ctx, {
    tenantId: actor.tenantId,
    meetingId,
    recordingId: row._id,
    actorUserId: actor.userId,
    provenance,
  });
  return null;
}
export async function listUnmatchedRecordings(
  ctx: QueryCtx | MutationCtx,
  actor: RecordingActor,
): Promise<{ recordings: RecordingView[]; capped: boolean }> {
  if (actor.role === "lead_generator")
    throw rejectRequest(
      "fathom.recording_forbidden",
      "You cannot access recordings.",
    );
  const result = await readLiveQueryRows(
    ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_recordedByUserId_and_matchStatus", (q) =>
        q
          .eq("tenantId", actor.tenantId)
          .eq("recordedByUserId", actor.userId)
          .eq("matchStatus", "unmatched"),
      ),
    50,
  );
  return {
    recordings: result.rows.map((row) => toRecordingView(row)),
    capped: result.capped,
  };
}
export const forMeeting = query({
  args: { meetingId: v.id("meetings") },
  returns: v.union(v.null(), recordingView),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [
      "tenant_master",
      "tenant_admin",
      "closer",
    ]);
    return getRecordingForMeeting(ctx, actor, args.meetingId);
  },
});
export const unmatched = query({
  args: {},
  returns: v.object({
    recordings: v.array(recordingView),
    capped: v.boolean(),
  }),
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, [
      "closer",
      "tenant_admin",
      "tenant_master",
    ]);
    return listUnmatchedRecordings(ctx, actor);
  },
});
export const attach = mutation({
  args: attachArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, [
      "closer",
      "tenant_admin",
      "tenant_master",
    ]);
    return attachRecordingCore(ctx, actor, args);
  },
});
/** The bookings nearest to a recording on each side, newest first: a busy closer's own day is never cut off. */
export async function bookingsAround(
  ctx: QueryCtx,
  a: { tenantId: Id<"tenants">; userId?: Id<"users">; recordedAt: number },
) {
  const { tenantId, userId } = a;
  const side = (range: { from: number; to: number }, order: "asc" | "desc") =>
    readLiveQueryRows(
      (userId
        ? ctx.db
            .query("meetings")
            .withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt", (q) =>
              q
                .eq("tenantId", tenantId)
                .eq("assignedCloserId", userId)
                .gte("scheduledAt", range.from)
                .lt("scheduledAt", range.to),
            )
        : ctx.db
            .query("meetings")
            .withIndex("by_tenantId_and_scheduledAt", (q) =>
              q.eq("tenantId", tenantId).gte("scheduledAt", range.from).lt("scheduledAt", range.to),
            )
      ).order(order),
      100,
    );
  const before = await side({ from: a.recordedAt - 30 * 86400_000, to: a.recordedAt }, "desc");
  const after = await side({ from: a.recordedAt, to: a.recordedAt + 30 * 86400_000 }, "asc");
  return {
    meetings: [...after.rows.reverse(), ...before.rows].map((m) => ({
      meetingId: m._id,
      label: m.leadName ?? "Sales call",
      scheduledAt: m.scheduledAt,
      status: m.status,
    })),
    capped: before.capped || after.capped,
  };
}
export const assignmentMeetings = query({
  args: { recordedAt: v.number(), userId: v.optional(v.id("users")) },
  returns: v.object({
    meetings: v.array(
      v.object({
        meetingId: v.id("meetings"),
        label: v.string(),
        scheduledAt: v.number(),
        status: meetingStatus,
      }),
    ),
    capped: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ["closer", "tenant_admin", "tenant_master"]);
    return bookingsAround(ctx, {
      tenantId: actor.tenantId,
      userId: actor.role === "closer" ? actor.userId : args.userId,
      recordedAt: args.recordedAt,
    });
  },
});
export const transcriptAccess = internalQuery({
  args: { recordingId: v.id("callRecordings") },
  returns: v.union(
    v.null(),
    v.object({
      storageId: v.optional(v.id("_storage")),
      expiresAt: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db.get("callRecordings", args.recordingId);
    if (!row) return null;
    // The lines of a recording of several calls are read through its parts,
    // each verified to hold one prospect. The review dialog reads the source
    // itself through `review.ts`.
    const readable = isPart(row)
      ? sliceServed(row, await ctx.db.get("tenants", row.tenantId))
      : row.scope !== "shared";
    return {
      storageId: readable ? row.transcriptStorageId : undefined,
      expiresAt: row.transcriptExpiresAt ?? row.recordingStartAt + 90 * 86400_000,
    };
  },
});
