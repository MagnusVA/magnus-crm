import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { invitationCurrent } from "./bookingSlots";
import { isPart, sliceServed } from "../fathom/slices";
import { canRecordMeetingOutcome, describeDealState } from "../opportunities/dealGuards";

/** How long before a call its outcome can be recorded. */
export const OUTCOME_LEAD_MS = 5 * 60_000;

export function isMeetingOutcomeEligible(
  meeting: Doc<"meetings">,
  now: number,
): boolean {
  return (
    meeting.status === "scheduled" &&
    now >= meeting.scheduledAt - OUTCOME_LEAD_MS
  );
}

/** The attendance a missed meeting has: canceled or no-show. */
export type MissedMeetingStatus = "canceled" | "no_show";

export function isMissedMeetingStatus(
  status: Doc<"meetings">["status"],
): status is MissedMeetingStatus {
  return status === "canceled" || status === "no_show";
}

// Far above the recording rows one meeting has: a part retired and its
// replacement, a single match left behind by an undo.
const MEETING_RECORDING_SCAN = 10;

/**
 * The recording a person confirmed is this meeting's call, or null: a single
 * call matched to it, or a part of a longer recording whose lines may be read
 * (`sliceServed`). A waiting part, a shared source or an unmatched row is not
 * one.
 */
export async function confirmedRecordingOf(
  ctx: QueryCtx | MutationCtx,
  meeting: Pick<Doc<"meetings">, "_id" | "tenantId">,
): Promise<Doc<"callRecordings"> | null> {
  const rows = await ctx.db
    .query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meeting._id))
    .take(MEETING_RECORDING_SCAN);
  let tenant: Doc<"tenants"> | null | undefined;
  for (const row of rows) {
    if (row.tenantId !== meeting.tenantId || row.matchStatus !== "matched") continue;
    if (!isPart(row)) {
      if (row.scope !== "shared") return row;
      continue;
    }
    tenant ??= await ctx.db.get("tenants", meeting.tenantId);
    if (sliceServed(row, tenant)) return row;
  }
  return null;
}

/**
 * A missed meeting with a confirmed recording: canceled or no-show, with a
 * recording matched to it as one call or as a verified part. A person may
 * record its result, which marks it held (lib/missedMeetingResult.ts). The
 * recording never records attendance by itself.
 */
export async function isMissedMeetingWithConfirmedRecording(
  ctx: QueryCtx | MutationCtx,
  meeting: Doc<"meetings">,
): Promise<boolean> {
  return (
    isMissedMeetingStatus(meeting.status) &&
    (await confirmedRecordingOf(ctx, meeting)) !== null
  );
}

/** The invitation host alone does not get access to another closer's deal.
 * A different Calvana host also puts this call's actions in admin review. */
export function ownsMeeting(
  meeting: Doc<"meetings">, deal: Doc<"opportunities">, userId: Id<"users">,
): boolean {
  return deal.assignedCloserId === userId &&
    (meeting.bookingProvider !== "calvana" || meeting.assignedCloserId === userId);
}

export async function assertCanRecordMeetingOutcome(ctx: Pick<QueryCtx, "db">, args: {
  meeting: Doc<"meetings">;
  opportunity: Doc<"opportunities">;
  userId: Id<"users">;
  role: Doc<"users">["role"];
  now: number;
}): Promise<void> {
  const isAdmin =
    args.role === "tenant_master" || args.role === "tenant_admin";

  if (args.meeting.opportunityId !== args.opportunity._id) {
    throw new Error("Meeting does not belong to this opportunity");
  }
  if (args.meeting.tenantId !== args.opportunity.tenantId) {
    throw new Error("Meeting tenant does not match opportunity tenant");
  }
  if (args.meeting.status !== "scheduled") {
    throw new Error(`Meeting is not scheduled (current: ${args.meeting.status})`);
  }
  // Booked, or Call held for a side deal a booking joined: today's `scheduled`.
  if (!canRecordMeetingOutcome(args.opportunity)) {
    throw new Error(
      `The deal isn't Booked (current: ${describeDealState(args.opportunity)})`,
    );
  }
  if (!isAdmin && !ownsMeeting(args.meeting, args.opportunity, args.userId)) {
    throw new Error("Not your meeting");
  }
  if (!isAdmin && !isMeetingOutcomeEligible(args.meeting, args.now)) {
    throw new Error("Outcome actions open 5 minutes before the scheduled time.");
  }
  if (!(await invitationCurrent(ctx, args.meeting))) {
    throw new Error("Review the updated invitation before recording a result.");
  }
}
