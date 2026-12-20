import { ownsMeeting } from "../lib/outcomeEligibility";
import { sliceServed } from "../fathom/slices";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx, MutationCtx } from "../_generated/server";
import type { TenantUserResult } from "../requireTenantUser";
import { isOtherProspectsCall } from "../secondOpinion/trigger";
import { effectiveSettings } from "./settings";

export const VIEWER_ROLES = [
  "tenant_master",
  "tenant_admin",
  "closer",
  "lead_generator",
] as const;

/** Auth stays in the public handler; unsupported roles get an empty card. */
export async function insightsViewer(
  ctx: QueryCtx | MutationCtx,
  actor: TenantUserResult,
) {
  if (actor.role === "lead_generator") return null;
  const [tenant, user] = await Promise.all([
    ctx.db.get("tenants", actor.tenantId),
    ctx.db.get("users", actor.userId),
  ]);
  if (!tenant || !user || user.tenantId !== tenant._id) return null;
  return {
    tenant,
    user,
    isAdmin: actor.role === "tenant_master" || actor.role === "tenant_admin",
    settings: effectiveSettings(tenant),
  };
}
export type InsightsViewer = NonNullable<
  Awaited<ReturnType<typeof insightsViewer>>
>;

/** The deal's current assignment controls access, including older meetings. */
export async function canSeeMeeting(
  ctx: QueryCtx | MutationCtx,
  viewer: InsightsViewer,
  meeting: Doc<"meetings">,
): Promise<boolean> {
  if (meeting.tenantId !== viewer.tenant._id) return false;
  const deal = await ctx.db.get("opportunities", meeting.opportunityId);
  return (
    !!deal &&
    deal.tenantId === viewer.tenant._id &&
    (viewer.isAdmin || ownsMeeting(meeting, deal, viewer.user._id))
  );
}

/**
 * What a call's insights need: the deal's closer and admins (as
 * `canSeeMeeting`), or the closer who took the call on another closer's
 * booking. A closer who recorded their own booking follows the deal: when the
 * deal moves on, so does the call. Results and suggestions keep `canSeeMeeting`.
 */
export async function canReadCall(
  ctx: QueryCtx | MutationCtx,
  viewer: InsightsViewer,
  meeting: Doc<"meetings">,
): Promise<boolean> {
  if (await canSeeMeeting(ctx, viewer, meeting)) return true;
  if (meeting.bookingProvider === "calvana") return false;
  if (meeting.tenantId !== viewer.tenant._id) return false;
  const recording = await ctx.db
    .query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meeting._id))
    .first();
  return (
    !!recording &&
    recording.tenantId === viewer.tenant._id &&
    recording.matchStatus === "matched" &&
    recording.recordedByUserId === viewer.user._id &&
    meeting.assignedCloserId !== viewer.user._id
  );
}

export type CallHeader = Extract<Doc<"callInsightFacts">, { kind: "call" }>;
export type ItemFact = Exclude<Doc<"callInsightFacts">, { kind: "call" }>;

/** Recheck matching and person identity so stale publications never leak words. */
export async function visibleHeader(
  ctx: QueryCtx | MutationCtx,
  viewer: InsightsViewer,
  meeting: Doc<"meetings">,
  header: CallHeader,
): Promise<boolean> {
  if (
    header.tenantId !== viewer.tenant._id ||
    header.meetingId !== meeting._id ||
    !header.active
  )
    return false;
  const recording = await ctx.db.get("callRecordings", header.recordingId);
  return (
    !!recording &&
    recording.tenantId === viewer.tenant._id &&
    recording.matchStatus === "matched" &&
    recording.meetingId === meeting._id &&
    // A call cut from a longer recording shows nothing once its lines stop being served.
    (recording.sourceRecordingId === undefined || sliceServed(recording, viewer.tenant)) &&
    !(await isOtherProspectsCall(ctx, meeting, recording))
  );
}

export function atTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
}
