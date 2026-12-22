import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { selectedProvider } from "../lib/bookingProvider";
import { canonical } from "./cancellation";
import { approved, CATALOG_REFRESH_INTERVAL, roster } from "./catalog";
import { classifyRoster, inspectionStamp, rosterCandidates } from "./rosterRefresh";
import { effectiveHosts, rosterWindow, samePool } from "./rosterHistory";
import { closeApproval } from "./routeHistory";
import type { Catalog } from "./schema";

type Connection = Doc<"calvanaConnections">;
type Inspection = {
  catalog: Catalog;
  checkedAt: number;
  timezone?: string;
  inspection?: {
    stamp: string;
    version: number | null;
    forms?: "same" | "changed" | "interrupted";
  };
};

// The human approval identifies the permitted mappings. Never replace it
// with a system-authored setup or infer it from a matching display name.
async function authority(ctx: MutationCtx, conn: Connection, version: number, ids: string[], at: number) {
  const [[row, previous], [latest, earlier]] = await Promise.all([
    ctx.db.query("bookingProviderChanges").withIndex("by_tenantId_and_reason_and_version", (q) =>
      q.eq("tenantId", conn.tenantId).eq("reason", "setup")).order("desc").take(2),
    ctx.db.query("bookingProviderChanges").withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
      q.eq("tenantId", conn.tenantId).eq("reason", "setup")).order("desc").take(2),
  ]);
  if (!row || row._id !== latest?._id || row.version === previous?.version || row.changedAt === earlier?.changedAt ||
      !Number.isSafeInteger(row.version) || row.version < 1 || row.version > version ||
      row.userId !== conn.approvedBy || row.changedAt !== conn.approvedAt || row.invalidatedAt !== undefined ||
      !row.mappings || canonical(row.mappings) !== canonical(conn.mappings) ||
      !row.routes || row.routes.workspaceId !== conn.workspaceId || !Number.isSafeInteger(row.routes.generation) ||
      row.routes.generation < 1 || row.routes.generation > conn.generation) return;

  const forms = row.routes.forms;
  if (forms.length !== row.mappings.forms.length || row.mappings.forms.some(({ formId }) => {
    const form = conn.catalog.forms.find((f) => f.id === formId);
    return !form || canonical(forms.find((f) => f.id === formId)?.calendars) !== canonical(form.calendars);
  })) return;

  // Only the writer can look behind a pending check, to prove that the
  // previous pool it is about to record was actually in force.
  const prior = { ...conn, rosterPending: undefined };
  for (const id of ids) {
    const calendar = conn.catalog.calendars.find((c) => c.id === id);
    const history = await rosterWindow(ctx, prior, id, at);
    if (!calendar || !history || history.after ||
        !samePool(effectiveHosts(row, id, history.before) ?? [], calendar.hosts)) return;
  }
  return row;
}

async function inFlight(ctx: MutationCtx, conn: Connection, ids: string[]) {
  // Include legacy reservations with no calendar. Unrelated commands
  // must not use up a scan limit or cause a calendar to wait.
  for (const id of [undefined, ...ids]) {
    for (const state of ["sending", "uncertain"] as const) {
      for (const op of ["create", "reschedule", "change_host"]) {
        const command = await ctx.db.query("bookingCommands")
          .withIndex("by_tenantId_and_provider_and_calendarId_and_state_and_operation", (q) =>
            q.eq("tenantId", conn.tenantId).eq("provider", "calvana").eq("calendarId", id)
              .eq("state", state).eq("operation", op)).first();
        if (command) return true;
      }
    }
  }
  return false;
}

// Share one short retry budget between webhook hints, slow or stale
// inspections, temporary health issues and in-flight staff commands.
async function recheck(ctx: MutationCtx, conn: Connection) {
  const now = Date.now();
  if ((conn.rosterRecheckAt ?? 0) > now) return {};
  const recent = conn.rosterQuickChecks;
  const window = recent && now - recent.startedAt < CATALOG_REFRESH_INTERVAL ? recent : { startedAt: now, count: 0 };
  if (window.count >= 2) return { rosterRecheckAt: undefined };
  const due = now + (window.count === 0 ? 30_000 : 60_000);
  await ctx.scheduler.runAt(due, internal.calvana.connections.recheckRoster, {
    tenantId: conn.tenantId, generation: conn.generation, due,
  });
  return { rosterRecheckAt: due, rosterQuickChecks: { ...window, count: window.count + 1 } };
}

// A signed original can be the first sign of a new host. Request a
// normal catalog inspection, never grant access on the webhook alone.
export async function requestRosterCheck(ctx: MutationCtx, conn: Connection) {
  if (conn.rosterPending || (conn.rosterRecheckAt ?? 0) > Date.now()) return;
  await ctx.db.patch("calvanaConnections", conn._id, await recheck(ctx, conn));
}

// The final pool can match the cached one even after a host left. Track
// only absences among the cached hosts. A legacy or oversized interval
// cannot establish continuous membership for a queued transfer.
function observedAbsences(conn: Connection, ids: string[], catalog: Catalog) {
  const prior = conn.rosterPending;
  if (prior && !prior.observedAbsent) return;
  const removed = new Map(prior?.observedAbsent?.map(({ calendarId, hosts }) => [calendarId, new Set(hosts)]));
  const current = new Map(catalog.calendars.map((c) => [c.id, c.hosts]));
  const affected = new Set(ids);
  for (const { id, hosts } of conn.catalog.calendars) {
    if (!affected.has(id)) continue;
    const present = new Set(current.get(id));
    const absent = removed.get(id) ?? new Set<string>();
    for (const host of hosts) if (!present.has(host)) absent.add(host);
    if (absent.size) removed.set(id, absent);
  }
  const result = [...removed].map(([calendarId, hosts]) => ({ calendarId, hosts: [...hosts].sort() }));
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength <= 16 * 1024) return result;
}

async function deferRoster(ctx: MutationCtx, conn: Connection, ids: string[], at: number, catalog?: Catalog) {
  const pending = conn.rosterPending;
  await ctx.db.patch("calvanaConnections", conn._id, {
    rosterPending: {
      ...pending, calendarIds: ids, previousCheckedAt: pending?.previousCheckedAt ?? conn.checkedAt,
      observedAbsent: catalog ? observedAbsences(conn, ids, catalog) : pending?.observedAbsent,
      observedAt: Math.max(at, pending?.observedAt ?? 0), attempts: (pending?.attempts ?? 0) + 1,
    },
    ...await recheck(ctx, conn),
  });
}

// Capture membership independently from adoption eligibility. A concurrent
// form edit, partial probe or later reversal cannot erase this interval.
export async function noteRoster(ctx: MutationCtx, conn: Connection, catalog: Catalog, at: number) {
  const setup = conn.mappings;
  if (!setup || !conn.approvedAt || at < (conn.lastGoodCatalogAt ?? conn.checkedAt)) return;
  const mapped = new Set(setup.calendars.map((c) => c.calendarId));
  for (const { formId } of setup.forms) {
    for (const id of conn.catalog.forms.find((form) => form.id === formId)?.calendars ?? []) mapped.add(id);
  }
  const before = new Map(conn.catalog.calendars.map((c) => [c.id, c.hosts]));
  const after = new Map(catalog.calendars.map((c) => [c.id, c.hosts]));
  const changed = [...mapped].filter((id) => canonical(before.get(id)) !== canonical(after.get(id)));
  const ids = [...new Set([...conn.rosterPending?.calendarIds ?? [], ...changed])].sort();
  if (!ids.length) return;
  // A scope denial can be committed before the parallel calendar read
  // finishes. Preserve the denial and close at the prior good check.
  if (conn.error) {
    await closeApproval(ctx, conn);
    await ctx.db.patch("calvanaConnections", conn._id, {
      approvedAt: undefined, rosterPending: undefined, rosterRecheckAt: undefined,
    });
    return;
  }
  const requiresApproval = conn.rosterPending?.requiresApproval ||
    rosterCandidates(conn.catalog, catalog, setup, ids).kind !== "candidate";
  const rosterPending = {
    calendarIds: ids, observedAt: at, previousCheckedAt: conn.rosterPending?.previousCheckedAt ?? conn.checkedAt,
    attempts: conn.rosterPending?.attempts ?? 0, ...(requiresApproval && { requiresApproval: true as const }),
    observedAbsent: observedAbsences(conn, ids, catalog),
  };
  await ctx.db.patch("calvanaConnections", conn._id, { rosterPending });
  return inspectionStamp({ ...conn, rosterPending });
}

export async function interruptRoster(ctx: MutationCtx, conn: Connection) {
  const pending = conn.rosterPending;
  if (pending) await deferRoster(ctx, conn, pending.calendarIds, pending.observedAt);
}

export async function adoptRoster(ctx: MutationCtx, conn: Connection, input: Inspection) {
  const { catalog, checkedAt, inspection } = input;
  const now = Date.now();
  if (!conn.mappings || !conn.approvedAt || !conn.approvedBy || !approved(conn, now) ||
      conn.lastGoodCatalogAt !== conn.checkedAt || !Number.isSafeInteger(conn.checkedAt) ||
      !Number.isSafeInteger(conn.generation) || conn.generation < 1) return "manual";

  const tenant = await ctx.db.get("tenants", conn.tenantId);
  if (!tenant || tenant.status !== "active" || selectedProvider(tenant) !== "calvana") return "manual";
  const version = tenant.bookingProviderVersion ?? 0;
  const pending = conn.rosterPending;
  if (!inspection && !pending && rosterCandidates(conn.catalog, catalog, conn.mappings).kind !== "candidate")
    return "manual";
  if (!inspection || inspection.version !== version || inspection.stamp !== await inspectionStamp(conn) ||
      !Number.isSafeInteger(checkedAt) || checkedAt > now || now - checkedAt > 60_000 ||
      checkedAt <= Math.max(conn.checkedAt, conn.approvedAt, conn.rosterAt ?? 0) ||
      (pending && checkedAt < pending.observedAt)) {
    const candidate = rosterCandidates(conn.catalog, catalog, conn.mappings, pending?.calendarIds);
    if (candidate.kind === "candidate" && candidate.calendarIds.length <= 32 &&
        Number.isSafeInteger(checkedAt) && checkedAt <= now && checkedAt >= conn.checkedAt) {
      await deferRoster(ctx, conn, candidate.calendarIds, checkedAt, catalog);
    } else {
      await ctx.db.patch("calvanaConnections", conn._id, await recheck(ctx, conn));
    }
    return "stale";
  }

  if (pending?.requiresApproval || input.timezone !== conn.timezone || !inspection.forms || inspection.forms === "changed" ||
      (pending && pending.previousCheckedAt !== conn.checkedAt)) return "manual";
  const result = classifyRoster(conn.catalog, catalog, conn.mappings, await roster(ctx, conn.tenantId), pending?.calendarIds);
  if (result.kind !== "candidate" && result.kind !== "defer") return "manual";
  const ids = result.calendarIds;
  if (ids.length > 32) return "manual";
  const setup = await authority(ctx, conn, version, ids, checkedAt);
  if (!setup) return "manual";
  if (inspection.forms === "interrupted" || result.kind === "defer" || await inFlight(ctx, conn, ids)) {
    await deferRoster(ctx, conn, ids, checkedAt, catalog);
    return "deferred";
  }

  // Include pending calendars even if the pool has since reverted. The
  // interval between the observations is still unknown in that case.
  const absent = observedAbsences(conn, ids, catalog);
  for (const calendarId of ids) {
    await ctx.db.insert("calvanaRosterChanges", {
      observedAbsent: absent && (absent.find((entry) => entry.calendarId === calendarId)?.hosts ?? []),
      tenantId: conn.tenantId, workspaceId: conn.workspaceId, generation: conn.generation,
      setupId: setup._id, setupVersion: setup.version, calendarId,
      previousCheckedAt: conn.checkedAt, checkedAt, acceptedAt: now,
      previousHosts: conn.catalog.calendars.find((c) => c.id === calendarId)!.hosts,
      hosts: catalog.calendars.find((c) => c.id === calendarId)!.hosts,
    });
  }
  await ctx.db.patch("calvanaConnections", conn._id, {
    catalog, checkedAt, lastGoodCatalogAt: checkedAt, rosterAt: now,
    rosterPending: undefined, rosterRecheckAt: undefined,
  });
  return "adopted";
}
