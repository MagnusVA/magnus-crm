import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { issuedWhileSelected } from "../lib/bookingProvider";
import type { Mappings } from "./schema";

type Connection = Doc<"calvanaConnections">;
type Change = Doc<"bookingProviderChanges">;
type Reader = Pick<QueryCtx, "db">;
type Route = { calendarId: string; formId?: string; hostId?: string };

export async function firstCalvanaActivation(ctx: Reader, conn: Connection) {
  // A switch *back* to Calvana must never bring ordinary live calls into this import.
  const first = await ctx.db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
      q.eq("tenantId", conn.tenantId).eq("reason", "switch")).first();
  let cutover = conn.connectedAt;
  if (first?.previous === "calendly" && first.selected === "calvana") {
    cutover = first.changedAt;
  } else {
    // Onboarding selects Calvana when the webhook verifies, after setup started.
    // A later key replacement leaves the selection unchanged.
    const initial = await ctx.db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
        q.eq("tenantId", conn.tenantId).eq("reason", "connection")).first();
    if (initial?.previous === "calendly" && initial.selected === "calvana" &&
        (!first || initial.changedAt <= first.changedAt)) cutover = initial.changedAt;
  }
  return cutover;
}

// A booking exactly at a switch is outside both providers' active windows.
// A verified first connection can accept bookings from that instant.
export async function outsideInitialWindow(ctx: Reader, conn: Connection, bookedAt: number) {
  const at = await firstCalvanaActivation(ctx, conn);
  if (bookedAt !== at) return bookedAt < at;
  const tenant = await ctx.db.get("tenants", conn.tenantId);
  return !tenant || !await issuedWhileSelected(ctx, tenant, "calvana", bookedAt);
}

// A setting can change after someone books, or after a staff create is
// reserved, but before its first webhook arrives. Keep just the approved
// edges alongside the existing versioned mapping, never the catalog itself.
export function approvedRoutes(conn: Connection, setup: Mappings): NonNullable<Change["routes"]> {
  const forms = new Set(setup.forms.map((f) => f.formId));
  const calendars = new Set(setup.calendars.map((c) => c.calendarId));
  return {
    workspaceId: conn.workspaceId,
    generation: conn.generation,
    forms: conn.catalog.forms.filter((f) => forms.has(f.id)).map(({ id, calendars }) => ({ id, calendars })),
    calendars: conn.catalog.calendars.filter((c) => calendars.has(c.id)).map(({ id, hosts }) => ({ id, hosts })),
  };
}

// Polling discovers drift after the fact. The last successful observation
// is the last time we can prove the old catalog was still in force.
export async function closeApproval(ctx: MutationCtx, conn: Connection) {
  if (!conn.approvedAt) return;
  const row = await setupAt(ctx, conn, conn.approvedAt);
  if (row && row.invalidatedAt === undefined) {
    await ctx.db.patch("bookingProviderChanges", row._id, {
      invalidatedAt: conn.lastGoodCatalogAt ?? conn.checkedAt,
    });
  }
}

export function setupAt(ctx: Reader, conn: Connection, at: number, version?: number) {
  const history = ctx.db.query("bookingProviderChanges");
  return (version === undefined
    ? history.withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
        q.eq("tenantId", conn.tenantId).eq("reason", "setup").lte("changedAt", at),
      )
    : history.withIndex("by_tenantId_and_reason_and_version", (q) =>
        q.eq("tenantId", conn.tenantId).eq("reason", "setup").lte("version", version),
      )
  ).order("desc").first();
}

function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((id) => b.includes(id));
}

export async function routeStillMatches(
  ctx: Reader,
  conn: Connection,
  { calendarId, formId, hostId }: Route,
  at: number,
  commandVersion?: number,
) {
  const current = conn.mappings;
  if (!current || !conn.approvedAt) return false;
  if (commandVersion === undefined && at > conn.approvedAt) return true;
  const change = await setupAt(ctx, conn, at, commandVersion);
  if (!change) {
    // An existing installation can have an approved catalog but no version
    // history. Once a setup is saved, never guess at a missing older route.
    return !(await setupAt(ctx, conn, conn.approvedAt));
  }
  // An admin can save the cached catalog again between the last good poll
  // and discovery of drift. That cutoff applies to every earlier approval
  // during the gap, including the one in force when this booking was made.
  const cutoff = await ctx.db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_invalidatedAt", (q) =>
      q.eq("tenantId", conn.tenantId).gt("invalidatedAt", undefined).lte("invalidatedAt", at),
    ).order("desc").first();
  if (cutoff && cutoff.version >= change.version) return false;
  if (commandVersion === undefined && change.changedAt === at) return false;
  const saved = change.mappings;
  if (!saved) return false;
  const before = saved.calendars.find((c) => c.calendarId === calendarId);
  const after = current.calendars.find((c) => c.calendarId === calendarId);
  if (!before || !after || before.programId !== after.programId) return false;
  const edges = change.routes;
  // Key rotation keeps the same workspace and approval when the catalog
  // is unchanged. The worker separately fences its live generation.
  if (!edges) return change.changedAt === conn.approvedAt;
  if (edges.workspaceId !== conn.workspaceId) return false;
  const approvedHosts = edges.calendars.find((c) => c.id === calendarId)?.hosts;
  const hosts = conn.catalog.calendars.find((c) => c.id === calendarId)?.hosts;
  if (!approvedHosts || !hosts || !sameIds(approvedHosts, hosts)) return false;
  if (hostId && !approvedHosts.includes(hostId)) return false;
  for (const id of hostId ? [hostId] : approvedHosts) {
    const user = saved.hosts.find((h) => h.memberId === id)?.userId;
    if (!user || current.hosts.find((h) => h.memberId === id)?.userId !== user) return false;
  }
  if (!formId) return true;
  const original = saved.forms.find((f) => f.formId === formId);
  const live = current.forms.find((f) => f.formId === formId);
  return !!(
    original && live &&
    edges.forms.find((f) => f.id === formId)?.calendars.includes(calendarId) &&
    conn.catalog.forms.find((f) => f.id === formId)?.calendars.includes(calendarId) &&
    original.purpose === live.purpose && original.handleQuestion === live.handleQuestion &&
    original.shared === live.shared && sameIds(original.teamIds, live.teamIds)
  );
}
