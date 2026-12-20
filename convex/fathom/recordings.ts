import type { FunctionReturnType } from "convex/server";
import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import {
  action,
  query,
  mutation,
  internalQuery,
  type QueryCtx,
  type MutationCtx,
} from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { requireTenantUser } from "../requireTenantUser";
import { requireTenantUserFromAction } from "../requireTenantUserFromAction";
import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";
import { candidateFor } from "./ingest";
import type { CrmRole } from "../lib/roleMapping";
import { rejectRequest } from "../lib/observability/errors";
import { WEB, type Provenance } from "../lib/outcomeCores";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { actionItem, matchMethod, meetingStatus } from "./validators";
import { onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import {
  addWaitingPart,
  isPart,
  leadOfMeeting,
  ANOTHERS_BOOKING,
  onAnothersBooking,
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
  // Who took the call, when it isn't the closer the meeting is booked with.
  recordedByName: v.optional(v.string()),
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
export type RecordingView = ReturnType<typeof toRecordingView> & { recordedByName?: string };

// A Calvana host transfer can precede the CRM handoff. Until the two
// assignments agree, only an admin may read or match a recording here.
async function calvanaHandoffPending(ctx:QueryCtx,actor:RecordingActor,meeting:Doc<"meetings">) {
  if (actor.role!=="closer" || meeting.bookingProvider!=="calvana") return false;
  const deal=await ctx.db.get("opportunities",meeting.opportunityId);
  return meeting.assignedCloserId!==actor.userId || !deal ||
    deal.tenantId!==actor.tenantId || deal.assignedCloserId!==actor.userId;
}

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
    await calvanaHandoffPending(ctx,actor,meeting) ||
    (actor.role === "closer" && meeting.assignedCloserId !== actor.userId)
  ) {
    throw rejectRequest(
      "fathom.meeting_forbidden",
      "You cannot access this meeting.",
    );
  }
  return meeting;
}
/**
 * Who may read the recording on a meeting: the meeting's assigned closer, the
 * closer who recorded it (a call taken on another closer's booking stays
 * theirs to read), and admins. Writes keep `requireRecordingMeeting`.
 */
export async function requireRecordingReader(
  ctx: QueryCtx | MutationCtx,
  actor: RecordingActor,
  meetingId: Id<"meetings">,
) {
  const meeting = await ctx.db.get("meetings", meetingId);
  const row = meeting
    ? await ctx.db
        .query("callRecordings")
        .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
        .first()
    : null;
  const recording =
    row && row.tenantId === actor.tenantId && row.matchStatus === "matched" ? row : null;
  if (
    !meeting ||
    meeting.tenantId !== actor.tenantId ||
    actor.role === "lead_generator" ||
    await calvanaHandoffPending(ctx,actor,meeting) ||
    (actor.role === "closer" &&
      meeting.assignedCloserId !== actor.userId &&
      recording?.recordedByUserId !== actor.userId)
  ) {
    throw rejectRequest(
      "fathom.meeting_forbidden",
      "You cannot access this meeting.",
    );
  }
  return { meeting, recording };
}
/** Internal read core. Authorizes the meeting before returning any recording content. Pages contain 100 lines. */
export async function getRecordingForMeeting(
  ctx: QueryCtx | MutationCtx,
  actor: RecordingActor,
  meetingId: Id<"meetings">,
): Promise<RecordingView | null> {
  const { meeting, recording: row } = await requireRecordingReader(ctx, actor, meetingId);
  if (!row) return null;
  // Taken by a closer the meeting isn't booked with: the card says who.
  const recorder =
    row.recordedByUserId && row.recordedByUserId !== meeting.assignedCloserId
      ? await ctx.db.get("users", row.recordedByUserId)
      : null;
  return {
    ...toRecordingView(
      row,
      await ctx.db.get("tenants", actor.tenantId),
      actor,
      row.sourceRecordingId ? await ctx.db.get("callRecordings", row.sourceRecordingId) : null,
    ),
    ...(recorder && recorder.tenantId === actor.tenantId
      ? { recordedByName: recorder.fullName ?? recorder.email }
      : {}),
  };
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
  // The booking as the person saw it when they confirmed: the attach is
  // refused when its status or its person changed since. A slot Calendly
  // canceled or moved, or a meeting a merge gave to someone else, changes
  // neither the recording's revision.
  expectedMeeting: v.optional(
    v.object({ status: meetingStatus, leadId: v.optional(v.id("leads")) }),
  ),
};
export type AttachArgs = {
  recordingId: Id<"callRecordings">;
  meetingId?: Id<"meetings">;
  notASalesCall?: boolean;
  wholeRecording?: boolean;
  expectedRevision?: number;
  expectedMeeting?: { status: Doc<"meetings">["status"]; leadId?: Id<"leads"> };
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
  // Adding a call is refused too: the closer couldn't save its times after
  // (`applySplit` replaces every part), so the whole recording goes to an admin.
  if (!admin && (await onAnothersBooking(ctx, row)))
    throw rejectRequest("fathom.recording_forbidden", ANOTHERS_BOOKING);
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
  // A recording of several calls set aside whole: its calls come back, waiting, on undo.
  const dismissingCalls = Boolean(args.notASalesCall) && parts.length > 0 && row.meetingId === undefined;
  // Nothing was linked before this decision, so `desk.reopen` can put it back exactly.
  const decidedFrom =
    (row.matchStatus === "unmatched" && parts.length === 0) || dismissingCalls
      ? {
          revision,
          scope: row.scope,
          suggestedMeetingIds: row.suggestedMeetingIds,
          rejectedMeetingIds: row.rejectedMeetingIds,
          matchedByUserId: row.matchedByUserId,
          ...(dismissingCalls ? { partMeetingIds: parts.map((part) => part.meetingId!) } : {}),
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
  const meeting = await requireRecordingMeeting(ctx, actor, meetingId);
  if (
    args.expectedMeeting &&
    (meeting.status !== args.expectedMeeting.status ||
      (args.expectedMeeting.leadId !== undefined &&
        (await leadOfMeeting(ctx, meeting)) !== args.expectedMeeting.leadId))
  )
    throw rejectRequest(
      "fathom.meeting_changed",
      "This booking changed since you looked at it. Check it again before you confirm.",
    );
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
const crossBooking = v.object({
  meetingId: v.id("meetings"),
  label: v.string(),
  scheduledAt: v.number(),
  status: meetingStatus,
  closerUserId: v.id("users"),
  closerName: v.string(),
  // The booked person has an email a speaker or an invitee of the recording used.
  emailMatch: v.boolean(),
});

/**
 * Every closer's bookings around a recording, for an admin placing a call one
 * closer took on another closer's booking. Each booking's person emails are
 * returned to the action only, which compares them and drops them.
 */
export const bookingsAcrossClosersFacts = internalQuery({
  args: { recordingId: v.id("callRecordings"), tenantId: v.id("tenants") },
  returns: v.union(
    v.null(),
    v.object({
      storageId: v.union(v.id("_storage"), v.null()),
      inviteeEmails: v.array(v.string()),
      recorderEmail: v.string(),
      meetings: v.array(
        v.object({
          meetingId: v.id("meetings"),
          label: v.string(),
          scheduledAt: v.number(),
          status: meetingStatus,
          closerUserId: v.id("users"),
          closerName: v.string(),
          emails: v.array(v.string()),
        }),
      ),
      capped: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db.get("callRecordings", args.recordingId);
    if (!row || row.tenantId !== args.tenantId || isPart(row)) return null;
    const around = await bookingsAround(ctx, { tenantId: args.tenantId, recordedAt: row.recordingStartAt });
    const closers = new Map<Id<"users">, string>();
    const meetings = [];
    for (const booking of around.meetings) {
      const meeting = await ctx.db.get("meetings", booking.meetingId);
      if (!meeting) continue;
      const closerUserId = meeting.assignedCloserId;
      if (!closers.has(closerUserId)) {
        const user = await ctx.db.get("users", closerUserId);
        closers.set(closerUserId, user?.fullName ?? user?.email ?? "Someone who left");
      }
      const person = await candidateFor(ctx, meeting);
      meetings.push({
        ...booking,
        closerUserId,
        closerName: closers.get(closerUserId)!,
        emails: person?.emails ?? [],
      });
    }
    const expired = (row.transcriptExpiresAt ?? row.recordingStartAt + 90 * 86400_000) <= Date.now();
    return {
      storageId: expired ? null : (row.transcriptStorageId ?? null),
      inviteeEmails: row.inviteeEmails,
      recorderEmail: row.recordedByEmail,
      meetings,
      capped: around.capped,
    };
  },
});

/** An admin's search of every closer's bookings around a recording: bookings whose person's email was on the call first. */
export const bookingsAcrossClosers = action({
  args: { recordingId: v.id("callRecordings") },
  returns: v.object({ meetings: v.array(crossBooking), capped: v.boolean() }),
  handler: async (ctx, args): Promise<{ meetings: Infer<typeof crossBooking>[]; capped: boolean }> => {
    const actor = await requireTenantUserFromAction(ctx, ["tenant_master", "tenant_admin"]);
    const facts: FunctionReturnType<typeof internal.fathom.recordings.bookingsAcrossClosersFacts> =
      await ctx.runQuery(internal.fathom.recordings.bookingsAcrossClosersFacts, {
        recordingId: args.recordingId,
        tenantId: actor.tenantId,
      });
    if (!facts)
      throw rejectRequest("fathom.recording_forbidden", "You cannot open this recording.");
    const onCall = new Set<string>();
    const add = (raw: string | undefined) => {
      const email = raw ? normalizeEmail(raw) : undefined;
      if (email && !isPlaceholderEmail(email)) onCall.add(email);
    };
    facts.inviteeEmails.forEach(add);
    const blob = facts.storageId ? await ctx.storage.get(facts.storageId) : null;
    if (blob) {
      const lines: unknown = JSON.parse(await blob.text());
      if (Array.isArray(lines))
        for (const line of lines) {
          const email: unknown = (line as { email?: unknown } | null)?.email;
          if (typeof email === "string") add(email);
        }
    }
    // The recorder is on every call they record.
    onCall.delete(normalizeEmail(facts.recorderEmail) ?? "");
    const meetings = facts.meetings
      .map(({ emails, ...booking }) => ({ ...booking, emailMatch: emails.some((email) => onCall.has(email)) }))
      // Stable: within each group the bookings keep their nearest-first order.
      .sort((a, b) => Number(b.emailMatch) - Number(a.emailMatch));
    return { meetings, capped: facts.capped };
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
