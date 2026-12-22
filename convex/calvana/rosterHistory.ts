import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { readLiveQueryRows } from "../lib/liveQueryBounds";

type Reader = Pick<QueryCtx, "db">;
type Connection = Doc<"calvanaConnections">;
type Observation = Doc<"calvanaRosterChanges">;
type Setup = Doc<"bookingProviderChanges">;
type Window = { before?: Observation; after?: Observation };

export const waitingForRoster = "Wait for Calvana to verify the calendar hosts.";
export const uncertainRoster = "Check the calendar’s host list when this booking was made.";

function pool(ids: string[]) {
  return ids.length > 0 && ids.every(Boolean) && new Set(ids).size === ids.length;
}

export function samePool(a: string[], b: string[]) {
  const set = new Set(a);
  return a.length === b.length && set.size === a.length && pool(b) && b.every((id) => set.has(id));
}

function valid(row: Observation, conn: Connection) {
  return Number.isSafeInteger(row.generation) && row.generation > 0 && row.generation <= conn.generation &&
    Number.isSafeInteger(row.setupVersion) && row.setupVersion > 0 &&
    [row.previousCheckedAt, row.checkedAt, row.acceptedAt].every(Number.isSafeInteger) &&
    row.previousCheckedAt > 0 && row.previousCheckedAt < row.checkedAt && row.checkedAt <= row.acceptedAt &&
    row.acceptedAt <= conn.rosterAt! && pool(row.previousHosts) && pool(row.hosts);
}

function ordered(a: Observation, b: Observation) {
  return a.acceptedAt < b.checkedAt && a.checkedAt <= b.previousCheckedAt &&
    a.generation <= b.generation && a.setupVersion <= b.setupVersion &&
    (a.setupVersion !== b.setupVersion || (a.setupId === b.setupId && samePool(a.hosts, b.previousHosts)));
}

const byCalendar = "by_tenantId_and_workspaceId_and_calendarId_and_acceptedAt";

// Observation starts increase, so the first acceptance at or after this
// instant also starts the earliest possible gap that could still cover it.
// A manual save or key rotation cannot remove a known gap in this workspace.
export async function rosterWindow(
  ctx: Reader, conn: Connection, calendarId: string, at: number,
  purpose: "assignment" | "historicalCancellation" | "transferRetry" = "assignment",
): Promise<Window | null> {
  // A deferral can precede the first accepted observation. The cached
  // calendar cannot certify a host while its replacement is being checked.
  const pending = conn.rosterPending;
  if (pending?.calendarIds.includes(calendarId) &&
      !(purpose === "historicalCancellation" && at < pending.previousCheckedAt)) return null;
  if (conn.rosterAt === undefined) return {};
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(conn.rosterAt) || conn.rosterAt > Date.now()) return null;
  const { tenantId, workspaceId } = conn;
  const [past, future] = await Promise.all([
    ctx.db.query("calvanaRosterChanges").withIndex(byCalendar, (q) =>
      q.eq("tenantId", tenantId).eq("workspaceId", workspaceId).eq("calendarId", calendarId).lt("acceptedAt", at))
      .order("desc").take(2),
    at > conn.rosterAt ? [] : ctx.db.query("calvanaRosterChanges").withIndex(byCalendar, (q) =>
      q.eq("tenantId", tenantId).eq("workspaceId", workspaceId).eq("calendarId", calendarId).gte("acceptedAt", at))
      .take(2),
  ]);
  const rows = [...past.toReversed(), ...future];
  if (rows.some((r, i) => !valid(r, conn) || (i > 0 && !ordered(rows[i - 1], r)))) return null;
  // An on-calendar transfer retry separately verifies that its host was
  // present on both sides of every observation, including this interval.
  if (purpose !== "transferRetry" && future[0] && future[0].previousCheckedAt <= at) return null;
  return { before: past[0], after: future[0] };
}

// Rotation may preserve a manual setup. An observation must name the same
// setup in that workspace and cannot predate the setup's generation.
export function effectiveHosts(setup: Setup, calendarId: string, before?: Observation) {
  const routes = setup.routes;
  if (!routes) return;
  const calendars = routes.calendars.filter((c) => c.id === calendarId);
  if (calendars.length !== 1) return;
  if (!before || before.acceptedAt < setup.changedAt) return calendars[0].hosts;
  if (before.acceptedAt === setup.changedAt || before.setupId !== setup._id ||
      before.setupVersion !== setup.version || before.generation < routes.generation ||
      before.workspaceId !== routes.workspaceId || before.calendarId !== calendarId ||
      (setup.invalidatedAt !== undefined && before.checkedAt > setup.invalidatedAt)) return;
  return before.hosts;
}

// A delayed organic booking can survive a change to other hosts. Require
// every difference through today to be explained by recorded observations.
// A staff reservation, in contrast, pins the entire pool even on reversal.
export async function explainsPoolChange(
  ctx: Reader, conn: Connection, first: Observation, original: string[], current: string[],
  retainedHost?: string,
) {
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaRosterChanges").withIndex(byCalendar, (q) =>
    q.eq("tenantId", conn.tenantId).eq("workspaceId", conn.workspaceId).eq("calendarId", first.calendarId)
      .gte("acceptedAt", first.acceptedAt)), 16, undefined, 256 * 1024);
  if (capped || rows[0]?._id !== first._id) return false;
  let hosts = original;
  for (const [i, row] of rows.entries()) {
    if (!valid(row, conn) || !samePool(hosts, row.previousHosts) || (i > 0 && !ordered(rows[i - 1], row)))
      return false;
    if (retainedHost && (!row.previousHosts.includes(retainedHost) || !row.hosts.includes(retainedHost) ||
        !row.observedAbsent || row.observedAbsent.includes(retainedHost))) return false;
    hosts = row.hosts;
  }
  return samePool(hosts, current);
}
