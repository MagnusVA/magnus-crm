import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { mutation, type MutationCtx } from "../_generated/server";
import { onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import { rejectRequest } from "../lib/observability/errors";
import { withdrawOpinions } from "../secondOpinion/trigger";
import { requireTenantUser } from "../requireTenantUser";
import { demoteToShared, isPart, withRejected } from "./parts";
import type { RecordingActor } from "./recordings";
import { decidedByPerson, HUMAN_DECISION } from "./rules";

/**
 * Takes back a decision Magnus made about a recording on its own: a link to
 * one meeting, a recording it treated as one call, or a dismissal by the
 * never-a-sales-call list. A person's own decision is put back with
 * `desk.reopen`, which this never does.
 */

/** A decision Magnus made alone, still standing as it made it. */
export function automaticDecision(row: Doc<"callRecordings">) {
  if (isPart(row) || decidedByPerson(row)) return null;
  if (row.matchStatus === "ignored" && row.autoRule === "list") return "dismissal" as const;
  if (row.matchStatus !== "matched" || row.meetingId === undefined) return null;
  return row.autoRule === "promotion" ? ("promotion" as const) : ("link" as const);
}

/** The recorder or an admin, on a decision they may take back. */
export function mayWithdraw(row: Doc<"callRecordings">, viewer: Pick<RecordingActor, "userId" | "role">) {
  const admin = viewer.role === "tenant_master" || viewer.role === "tenant_admin";
  return (admin || (viewer.role === "closer" && row.recordedByUserId === viewer.userId)) && automaticDecision(row) !== null;
}

/**
 * Puts a recording back to what it was before Magnus decided about it alone.
 * With `userId`, a person takes it back: the meeting is refused from now on
 * and the recording carries the mark. Without one, the re-check undoes its
 * own write, and the recording is left for the matcher to look at again.
 *
 * Writes nothing unless the recording is still at `expectedRevision` and the
 * decision is still Magnus's alone.
 *
 * One thing isn't put back: a recording that waited as several calls with no
 * part, and was then placed whole, comes back as one call. The evidence that
 * placed it read it as one, and the old flag is what kept it stuck.
 */
export async function withdrawAutomatic(
  ctx: MutationCtx,
  args: { recordingId: Id<"callRecordings">; expectedRevision: number; userId?: Id<"users"> },
  now: number,
): Promise<"withdrawn" | "stale" | "decided" | "not_automatic"> {
  const row = await ctx.db.get("callRecordings", args.recordingId);
  if (!row) return "not_automatic";
  if ((row.partsRevision ?? 0) !== args.expectedRevision) return "stale";
  if (!isPart(row) && decidedByPerson(row)) return "decided";
  const decision = automaticDecision(row);
  if (!decision) return "not_automatic";
  const person = args.userId !== undefined ? HUMAN_DECISION : { autoRule: undefined };
  const revision = args.expectedRevision + 1;

  if (decision === "promotion") {
    // Back to how it was before it was promoted: a recording of several calls,
    // its meeting a waiting part, and the split waiting for a check.
    await ctx.db.patch("callRecordings", row._id, person);
    await demoteToShared(ctx, row._id, now);
    return "withdrawn";
  }
  if (decision === "dismissal") {
    await ctx.db.patch("callRecordings", row._id, {
      matchStatus: "unmatched",
      matchMethod: undefined,
      matchedAt: undefined,
      deskReason: undefined,
      partsRevision: revision,
      ...person,
    });
    return "withdrawn";
  }
  const meetingId = row.meetingId!;
  await onRecordingUnmatchedForInsights(ctx, { recordingId: row._id });
  await withdrawOpinions(ctx, { meetingId, recordingId: row._id });
  await ctx.db.patch("callRecordings", row._id, {
    meetingId: undefined,
    matchStatus: "unmatched",
    matchMethod: undefined,
    matchedAt: undefined,
    partsRevision: revision,
    ...person,
    ...(args.userId !== undefined
      ? {
          rejectedMeetingIds: withRejected(row, meetingId),
          suggestedMeetingIds: row.suggestedMeetingIds?.filter((id) => id !== meetingId),
        }
      : {}),
  });
  return "withdrawn";
}

/** "Not this call": the recorder or an admin takes back what Magnus decided alone. */
export const withdraw = mutation({
  args: { recordingId: v.id("callRecordings"), expectedRevision: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ["closer", "tenant_admin", "tenant_master"]);
    const row = await ctx.db.get("callRecordings", args.recordingId);
    const admin = actor.role === "tenant_master" || actor.role === "tenant_admin";
    if (!row || row.tenantId !== actor.tenantId || (!admin && row.recordedByUserId !== actor.userId))
      throw rejectRequest("fathom.recording_forbidden", "You cannot change this recording.");
    const outcome = await withdrawAutomatic(ctx, { ...args, userId: actor.userId }, Date.now());
    if (outcome === "stale")
      throw rejectRequest(
        "fathom.decision_changed",
        "This recording changed since you opened it. Refresh the page and try again.",
      );
    if (outcome === "decided")
      throw rejectRequest(
        "fathom.person_decided",
        "A person decided this recording. Undo that decision from the Recordings desk instead.",
      );
    if (outcome === "not_automatic")
      throw rejectRequest("fathom.not_automatic", "There is no automatic decision to take back on this recording.");
    return null;
  },
});
