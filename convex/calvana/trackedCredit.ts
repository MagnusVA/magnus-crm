import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { normalizeUtmValue } from "../lib/attribution/normalize";
import { resolveAttributionForTenant } from "../lib/attribution/resolveAttribution";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { sha256Hex } from "../lib/secretBox";
import type { UtmParams } from "../lib/utmParams";
import type { OriginalProof } from "./bookingHistory";
import type { CalvanaBooking } from "./events";
import type { Mappings } from "./schema";

type Connection = Doc<"calvanaConnections">;
type Form = Mappings["forms"][number];
type Campaign = NonNullable<OriginalProof["campaign"]>;
export type BookingTimeExclusion = Extract<Doc<"calvanaObjects">["campaignReview"], { kind: "excludedAtBooking" }>;

// Call only after checking that the complete raw parameter set survived
// parsing. A later rebooking is compared with the *original* booking ID.
function reviewedSourceDigest(
  conn: Connection, bookingId: string, prospectId: string, calendarId: string, tags: UtmParams,
) {
  return sha256Hex(JSON.stringify([
    "reviewed-source-v1", conn.tenantId, conn.workspaceId, bookingId, prospectId, calendarId,
    Object.entries(tags).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  ]));
}

// A reviewed original has no public tags. Look up the last original even
// when intervening calls on other calendars fill the normal recent window.
export async function carriedReview(
  ctx: Pick<QueryCtx, "db">, conn: Connection, b: CalvanaBooking, tags: UtmParams | undefined,
) {
  if (!tags?.utm_source || !tags.utm_medium || !tags.utm_campaign || !b.prospect || !b.calendar || !b.bookedAt)
    return;
  const { tenantId } = conn;
  const prospectId = b.prospect.id;
  const calendarId = b.calendar.id;
  const original = await ctx.db.query("meetings")
    .withIndex("by_tenant_calvanaProspect_calendar_rescheduledFrom_createdAt", (q) => q.eq("tenantId", tenantId)
      .eq("calvanaProspectId", prospectId).eq("calvanaCalendarId", calendarId)
      .eq("rescheduledFromMeetingId", undefined).lte("createdAt", b.bookedAt!))
    .order("desc").first();
  const id = original?.calvanaBookingId;
  if (!id || id === b.id || original.utmParams) return;
  const cursor = await ctx.db.query("calvanaObjects").withIndex("by_tenantId_and_subjectId", (q) =>
    q.eq("tenantId", tenantId).eq("subjectId", id)).unique();
  // A move can advance the cursor's meeting pointer, but the original
  // booking ID is stable. Scope the next comparison to this new booking.
  if (cursor?.workspaceId !== conn.workspaceId || !cursor.reviewedSourceDigest ||
      cursor.reviewedSourceDigest !== await reviewedSourceDigest(conn, id, prospectId, calendarId, tags)) return;
  // A new ID could also be a fresh visit through the same reusable link.
  // Keep the call, and carry the original review reference across repeats.
  return {
    reviewedSourceDigest: await reviewedSourceDigest(conn, b.id, prospectId, calendarId, tags),
    ...(cursor.campaignReview ? { campaignReview: {
      kind: "possibleCarryover" as const, receiptId: cursor.campaignReview.receiptId,
    } } : {}),
  };
}

export function teamAllowed(form: Form, team: Doc<"attributionTeams">) {
  return form.teamIds.includes(team._id) || (form.shared && team.usesSharedEventTypes !== false);
}

const uncertain = "Magnus couldn’t verify the team and DM closer at the time of booking. Check the campaign before importing.";
const registryBytes = 512 * 1024;

// This proof can only exclude credit. In particular, the absence of a match
// today cannot establish that a team didn't have the link when it was used.
export async function reviewTrackedCredit(
  ctx: QueryCtx, conn: Connection, bookedAt: number, campaign: Campaign,
  old: Form, current: Form, calendarId: string, closerId: Id<"users">,
  legacy?: Pick<BookingTimeExclusion, "receiptId" | "bookingSetupId" | "reviewSetupId"> & { routeDigest: string },
) {
  const { tenantId } = conn;
  const migratedAt = (await ctx.db.get("tenants", tenantId))?.bookingCoverageMigratedAt;
  // The one-time coverage migration changed sharing without touching updatedAt.
  if (!migratedAt || !(migratedAt > 0 && migratedAt < bookedAt)) return uncertain;
  const state = createLiveReadState();
  const teams = await readLiveQueryRows(ctx.db.query("attributionTeams")
    .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId)), 64, state, registryBytes);
  const closers = await readLiveQueryRows(ctx.db.query("dmClosers")
    .withIndex("by_tenantId_and_teamId", (q) => q.eq("tenantId", tenantId)), 256, state, registryBytes);
  if (state.capped) return uncertain;
  const stable = (row: Doc<"attributionTeams"> | Doc<"dmClosers">) =>
    row.tenantId === tenantId && row.createdAt <= row.updatedAt &&
    [row._creationTime, row.createdAt, row.updatedAt].every((at) => at > 0 && at < bookedAt);
  const teamIds = new Set(teams.rows.map((team) => team._id));
  if (teams.rows.some((t) => !stable(t) || t.normalizedUtmSource !== normalizeUtmValue(t.utmSource)) ||
      closers.rows.some((c) => !stable(c) || !teamIds.has(c.teamId) ||
        c.normalizedUtmMedium !== normalizeUtmValue(c.utmMedium)) ||
      [...old.teamIds, ...current.teamIds].some((id) => !teamIds.has(id))) return uncertain;

  const source = normalizeUtmValue(campaign.tags.utm_source);
  const medium = normalizeUtmValue(campaign.tags.utm_medium);
  const sources = teams.rows.filter((t) => t.normalizedUtmSource === source);
  const matches = closers.rows.filter((c) => c.normalizedUtmMedium === medium);
  if (!sources.length || !matches.length)
    return "The campaign has no exact match for both the team and DM closer. Check the original tracking.";
  const [team] = sources;
  const [dm] = matches;
  if (sources.length !== 1 || matches.length !== 1 || !team.isActive || !dm.isActive || dm.teamId !== team._id)
    return uncertain;
  const resolved = await resolveAttributionForTenant(ctx, { tenantId, utmParams: campaign.tags });
  if (resolved.teamId !== team._id || resolved.dmCloserId !== dm._id) return uncertain;

  const before = teamAllowed(old, team);
  const now = teamAllowed(current, team);
  if (before && now) return "Both the original and current form settings allow this team. Verify DM credit before importing.";
  if (before) return "Only the original form settings allow this team. Verify DM credit before importing.";
  // Only the signed, preactivation route review can prove this earlier
  // exclusion independently. A later grant cannot confer historical credit.
  if (now && !legacy) return "Only the current form settings allow this team. Verify DM credit before importing.";

  const closer = await ctx.db.get("users", closerId);
  const member = closer?.teamMemberId && await ctx.db.get("teamMembers", closer.teamMemberId);
  if (closer?.tenantId !== tenantId || !closer.isActive || closer.role !== "closer" ||
      closer.deletedAt || closer.invitationStatus === "pending" || member?.tenantId !== tenantId)
    return "Check the sales closer’s team member link before importing.";

  const sourceDigest = await reviewedSourceDigest(conn, campaign.bookingId, campaign.prospectId, calendarId, campaign.tags);
  const decision = now ? legacy : undefined;
  // Bind even inactive aliases and the closer link to this one approval.
  // Keep the repeat comparison independent of the eligibility decision.
  const evidence = await sha256Hex(JSON.stringify([
    decision ? ["excluded-at-booking-v1", decision, sourceDigest] : "excluded-by-both",
    migratedAt, teams.rows, closers.rows, old, current, closerId, member._id,
  ]));
  return {
    closerMemberId: member._id, sourceDigest, evidence,
    ...(decision ? { campaignReview: {
      kind: "excludedAtBooking" as const, receiptId: decision.receiptId, evidence,
      bookingSetupId: decision.bookingSetupId, reviewSetupId: decision.reviewSetupId,
    } } : {}),
  };
}
