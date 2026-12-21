import { z } from "zod";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { TRANSACTION_RESERVE } from "../lib/liveQueryBounds";
import { CATALOG_TTL } from "./catalog";
import type { Catalog, Mappings } from "./schema";

type Connection = Doc<"calvanaConnections">;
type Setup = Doc<"bookingProviderChanges">;
type Routes = NonNullable<Setup["routes"]>;
type Group = {
  kind: "form" | "calendar";
  index: number | null;
  issue?: "missing" | "unrecorded" | "ambiguous";
  disabled?: boolean;
  unpublished?: boolean;
  unresolved?: number;
  added: (number | null)[];
  removed: (number | null)[];
};

const formTime = z.iso.datetime({ offset: true });
const valid = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n > 0;
const unique = (ids: string[]) => ids.every(Boolean) && new Set(ids).size === ids.length;

// Compare the choices saved in Magnus separately from the routes read from
// Calvana. A missing calendar and an explicit Direct assignment are distinct.
function choices(m: Mappings) {
  if (!unique(m.forms.map(f => f.formId)) || !unique(m.calendars.map(c => c.calendarId)) ||
      !unique(m.hosts.map(h => h.memberId)) || !unique(m.hosts.map(h => h.userId)) ||
      m.forms.some(f => !unique(f.teamIds))) return;
  return JSON.stringify([
    m.analytics,
    m.forms.map(f => JSON.stringify([f.formId, f.purpose, f.shared, f.handleQuestion, [...f.teamIds].sort()])).sort(),
    m.calendars.map(c => JSON.stringify([c.calendarId, c.programId])).sort(),
    m.hosts.map(h => JSON.stringify([h.memberId, h.userId])).sort(),
  ]);
}

// A duplicate ID cannot identify a position in the current catalog.
function indexed<T extends { id: string }>(rows: T[]) {
  const byId = new Map<string, { row: T; index: number } | null>();
  rows.forEach((row, index) => byId.set(row.id, !row.id || byId.has(row.id) ? null : { row, index }));
  return byId;
}

export function compareApproval(catalog: Catalog, current: Mappings, approved: Mappings,
  routes: Routes, cutoff: number, now: number) {
  const before = choices(approved);
  const after = choices(current);
  const mappings = !before || !after ? "unknown" : before === after ? "same" : "changed";
  const forms = indexed(catalog.forms);
  const calendars = indexed(catalog.calendars);
  const members = indexed(catalog.members);
  const previousForms = indexed(routes.forms);
  const previousCalendars = indexed(routes.calendars);
  const mappedForms = new Set(approved.forms.map(f => f.formId));
  const mappedCalendars = new Set(approved.calendars.map(c => c.calendarId));
  const formIds = new Set([...mappedForms, ...current.forms.map(f => f.formId), ...previousForms.keys()]);
  const calendarIds = new Set([...mappedCalendars, ...current.calendars.map(c => c.calendarId),
    ...previousCalendars.keys()]);
  const groups: Group[] = [];
  const edits: { index: number; at: number | null }[] = [];
  let changed = false;
  let unknown = mappings === "unknown";
  let omittedGroups = 0, omittedEdges = 0, omittedEdits = 0;
  let room = 100;

  function compare(group: Group, mapped: boolean, prior: string[] | undefined | null,
    latest: string[] | undefined | null, targets: Map<string, { index: number } | null>) {
    let hasDifference = false;
    if (mapped && latest === undefined) {
      // Approval required the parent to exist, even if its saved edges are unusable.
      group.issue = "missing";
      changed = true;
      if (!prior || !unique(prior)) unknown = true;
    } else if (prior === null || latest === null || (prior && !unique(prior)) || (latest && !unique(latest)) ||
        (prior !== undefined && !mapped)) {
      group.issue = "ambiguous";
      unknown = true;
    } else if (!prior || !latest) {
      // No historic host list was captured for unmapped destinations.
      group.issue = "unrecorded";
      unknown = true;
    } else {
      const oldSet = new Set(prior);
      const newSet = new Set(latest);
      const add = (list: Group["added"], id: string) => {
        changed = true;
        hasDifference = true;
        if (groups.length >= 50 || room === 0) omittedEdges++;
        else {
          list.push(targets.get(id)?.index ?? null);
          room--;
        }
      };
      for (const id of latest) if (!oldSet.has(id)) add(group.added, id);
      for (const id of prior) if (!newSet.has(id)) add(group.removed, id);
    }
    const unresolved = latest?.filter(id => !targets.get(id)).length;
    if (unresolved) {
      group.unresolved = unresolved;
      unknown = true;
    }
    if (group.disabled) changed = true;
    if (group.issue || group.unresolved || group.unpublished || group.disabled || hasDifference) {
      if (groups.length < 50) groups.push(group);
      else omittedGroups++;
    }
  }

  for (const id of formIds) {
    const form = forms.get(id);
    const prior = previousForms.get(id);
    const group: Group = { kind: "form", index: form?.index ?? null, added: [], removed: [] };
    if (form) {
      if (!form.row.live) group.unpublished = true;
      const { updatedAt } = form.row;
      const parsed = formTime.safeParse(updatedAt).success ? Date.parse(updatedAt) : NaN;
      const at = valid(parsed) && parsed <= now ? parsed : null;
      if (at === null || at > cutoff) {
        if (edits.length < 50) edits.push({ index: form.index, at });
        else omittedEdits++;
      }
    }
    compare(group, mappedForms.has(id), prior && prior.row.calendars, form && form.row.calendars, calendars);
    for (const destination of prior?.row.calendars ?? []) calendarIds.add(destination);
    for (const destination of form?.row.calendars ?? []) calendarIds.add(destination);
  }
  for (const id of calendarIds) {
    const calendar = calendars.get(id);
    const prior = previousCalendars.get(id);
    const group: Group = { kind: "calendar", index: calendar?.index ?? null, added: [], removed: [] };
    if (mappedCalendars.has(id) && calendar && !calendar.row.active) group.disabled = true;
    compare(group, mappedCalendars.has(id), prior && prior.row.hosts, calendar && calendar.row.hosts, members);
  }
  return {
    mappings,
    routes: changed ? (unknown ? "partial" : "changed") : (unknown ? "unknown" : "same"),
    forms: formIds.size, calendars: calendarIds.size, groups, edits, omittedGroups, omittedEdges, omittedEdits,
  } as const;
}

const unavailable = { state: "unavailable" } as const;

// This is an optional part of status. Leave room for four maximum-size
// documents plus the index reads, in addition to the usual transaction reserve.
async function fits(ctx: QueryCtx) {
  const { bytesRead, documentsRead, databaseQueries } = await ctx.meta.getTransactionMetrics();
  const room = (metric: typeof bytesRead) =>
    metric.remaining - (metric.remaining + metric.used) * TRANSACTION_RESERVE;
  return room(bytesRead) >= 5 * 1024 * 1024 && room(documentsRead) >= 8 && room(databaseQueries) >= 4;
}

export async function approvalReview(ctx: QueryCtx, tenant: Doc<"tenants">, conn: Connection | null) {
  if (tenant.status !== "active" || !conn?.verifiedAt || !conn.mappings || conn.approvedAt !== undefined) return;
  const now = Date.now();
  if (conn.error || !valid(conn.checkedAt) || conn.checkedAt > now || conn.checkedAt + CATALOG_TTL <= now ||
      (conn.lastGoodCatalogAt !== undefined && conn.lastGoodCatalogAt !== conn.checkedAt))
    return { state: "stale" } as const;
  if (conn.tenantId !== tenant._id || !valid(conn.generation) || !conn.workspaceId ||
      !valid(tenant.bookingProviderVersion)) return unavailable;

  try {
    if (!await fits(ctx)) return unavailable;
    const [byVersion, byTime] = await Promise.all([
      ctx.db.query("bookingProviderChanges").withIndex("by_tenantId_and_reason_and_version", q =>
        q.eq("tenantId", tenant._id).eq("reason", "setup")).order("desc").take(2),
      ctx.db.query("bookingProviderChanges").withIndex("by_tenantId_and_reason_and_changedAt", q =>
        q.eq("tenantId", tenant._id).eq("reason", "setup")).order("desc").take(2),
    ]);
    const [row, previous] = byVersion;
    if (!row || row._id !== byTime[0]?._id || row.changedAt === byTime[1]?.changedAt ||
        row.version === previous?.version || !valid(row.version) || row.version > tenant.bookingProviderVersion ||
        !row.mappings || !row.routes || row.routes.workspaceId !== conn.workspaceId ||
        !valid(row.routes.generation) || row.routes.generation > conn.generation ||
        (conn.approvedBy !== undefined && row.userId !== conn.approvedBy) ||
        !valid(row.changedAt) || row.changedAt > now || !valid(row.invalidatedAt) ||
        row.invalidatedAt > conn.checkedAt) return unavailable;
    // The recorded cutoff is the prior inspection, which can predate the save.
    return {
      state: "compared", approvedAt: row.changedAt, cutoff: row.invalidatedAt,
      checkedAt: conn.checkedAt, expiresAt: conn.checkedAt + CATALOG_TTL,
      ...compareApproval(conn.catalog, conn.mappings, row.mappings, row.routes, row.invalidatedAt, now),
    } as const;
  } catch {
    // Optional history must never prevent an admin from seeing the current setup.
    return unavailable;
  }
}
