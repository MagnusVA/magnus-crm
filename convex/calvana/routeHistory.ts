import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { issuedWhileSelected } from "../lib/bookingProvider";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import type { OriginalProof } from "./bookingHistory";
import { expectedRouteDigest } from "./legacyRoute";
import { effectiveHosts, explainsPoolChange, rosterWindow, samePool, uncertainRoster } from "./rosterHistory";
import type { Mappings } from "./schema";
import { reviewTrackedCredit } from "./trackedCredit";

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

// An admin can save the cached catalog again between the last good poll
// and discovery of drift. The cutoff applies to every earlier approval.
export function cutoffAt(ctx: Reader, conn: Connection, at: number) {
  return ctx.db.query("bookingProviderChanges").withIndex("by_tenantId_and_invalidatedAt", (q) =>
    q.eq("tenantId", conn.tenantId).gt("invalidatedAt", undefined).lte("invalidatedAt", at),
  ).order("desc").first();
}

// A review can confirm a missing program or a person. It cannot establish
// historical membership from a later list, even for an unlinked snapshot.
export async function rosterAllowsOriginal(ctx: Reader, conn: Connection, calendarId: string, hostId: string, at: number) {
  const window = await rosterWindow(ctx, conn, calendarId, at);
  if (!window) return false;
  if (!window.before && !window.after) {
    // An interrupted first check has no adoption row. Its cutoff still
    // survives a manual save, even when the original hosts return.
    if (conn.approvedAt && at > conn.approvedAt) return true;
    const cutoff = await cutoffAt(ctx, conn, at);
    return !cutoff || cutoff.version < ((await setupAt(ctx, conn, at))?.version ?? 0);
  }
  const [setup, cutoff] = await Promise.all([setupAt(ctx, conn, at), cutoffAt(ctx, conn, at)]);
  return !!setup && (!cutoff || cutoff.version < setup.version) &&
    setup.changedAt < at && setup.routes?.workspaceId === conn.workspaceId &&
    !!effectiveHosts(setup, calendarId, window.before)?.includes(hostId);
}

function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((id) => b.includes(id));
}

const historyRows = 24;
const historyBytes = 768 * 1024;
export const noInstagramQuestion = "The current setup selects no Instagram question for this form.";
const incomplete = "The saved Calvana setup history is incomplete. Check the original assignment in the Inbox.";
const conflict = "The saved Calvana setup has an ambiguous assignment. Check the closer and program.";

async function changeAtVersion(ctx: Reader, conn: Connection, version: number) {
  const reasons = ["setup", "pause", "connection", "switch"] as const;
  const matches = (await Promise.all(reasons.map((reason) => ctx.db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_reason_and_version", (q) =>
      q.eq("tenantId", conn.tenantId).eq("reason", reason).eq("version", version)).take(2)))).flat();
  return matches.length === 1 ? matches[0] : null;
}

// A proposal records the tenant's change counter when the worker processed
// the receipt. That can be much later than the actual booking. A missing
// version leaves every setup since receipt insertion as a possible source.
async function assignmentHistory(
  ctx: Reader, conn: Connection, bookedAt: number,
  { receivedAt, proposal }: Pick<Doc<"calvanaReceipts">, "receivedAt" | "proposal">, version: number,
) {
  const at = proposal?.setupVersion;
  const { tenantId } = conn;
  const now = Date.now();
  if (receivedAt < bookedAt || receivedAt > now ||
      (at !== undefined && (!Number.isSafeInteger(at) || at < 0 || at > version))) return incomplete;
  const [prior, next, inserted, proposalChange, first, cutoff] = await Promise.all([
    setupAt(ctx, conn, bookedAt),
    ctx.db.query("bookingProviderChanges").withIndex("by_tenantId_and_changedAt", (q) =>
      q.eq("tenantId", tenantId).gt("changedAt", bookedAt)).first(),
    ctx.db.query("bookingProviderChanges").withIndex("by_tenantId_and_changedAt", (q) =>
      q.eq("tenantId", tenantId).lt("changedAt", receivedAt)).order("desc").first(),
    at ? changeAtVersion(ctx, conn, at) : null,
    at ? setupAt(ctx, conn, bookedAt, at) : ctx.db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
        q.eq("tenantId", tenantId).eq("reason", "setup").lt("changedAt", receivedAt)).order("desc").first(),
    cutoffAt(ctx, conn, bookedAt),
  ]);
  if (at !== undefined && (at < (inserted?.version ?? 0) || (at > 0 && !proposalChange)))
    return "The saved proposal refers to an inconsistent Calvana setup version.";
  if (cutoff && cutoff.version >= (prior?.version ?? 0))
    return "The Calvana setup may already have changed when this call was booked.";

  // A host unlink can increment the version without a setup record. Never
  // infer continuity across a hole at booking or processing. A fresh setup
  // between those intervals establishes its own assignment.
  const bookingEnd = next?.changedAt ?? now;
  const reviewStart = first?.changedAt ?? proposalChange?.changedAt ?? receivedAt;
  const reviewEnd = proposalChange?.changedAt ?? now;
  const bookingStart = prior?.changedAt ?? Math.min(bookedAt, inserted?.changedAt ?? bookedAt);
  if (reviewStart > reviewEnd) return incomplete;
  const state = createLiveReadState();
  const range = (from: number, to: number, available: number) => readLiveQueryRows(ctx.db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_changedAt", (q) => q.eq("tenantId", tenantId).gte("changedAt", from).lte("changedAt", to)),
    available, state, historyBytes);
  // Only a saved setup can anchor a separate interval. A pause or a
  // reconnect alone must retain all the intervening changes.
  const separate = !!first && reviewStart > bookingEnd;
  const { rows } = await range(bookingStart, separate ? bookingEnd : Math.max(bookingEnd, reviewEnd), historyRows);
  if (separate && !state.capped) rows.push(...(await range(reviewStart, reviewEnd, historyRows - rows.length)).rows);
  if (state.capped || ((!at || !next) && (rows.at(-1)?.version ?? 0) !== version)) return incomplete;
  for (const [i, row] of rows.entries()) {
    if (!Number.isSafeInteger(row.version) || row.version <= 0 || row.version > version ||
        row.changedAt === bookedAt || row.changedAt > now) return incomplete;
    const prev = rows[i - 1];
    if (!prev) continue;
    if (row.changedAt <= prev.changedAt || row.version <= prev.version) return incomplete;
    if (row.version !== prev.version + 1 && !(separate && row._id === first?._id)) return incomplete;
  }
  const setups = rows.filter((row) => row.reason === "setup");
  if (setups.some((row) => !row.mappings)) return incomplete;
  const possible = setups.filter((row) => row._id === first?._id || (!at && row.changedAt >= receivedAt));
  const notes: string[] = [];
  if (!at && possible.length) notes.push("Magnus didn’t save which setup version was used to review this booking.");
  if (possible.some((row) => row.invalidatedAt !== undefined))
    notes.push("Magnus couldn’t confirm that the saved setup was still approved when the booking was reviewed.");
  if (!prior && notes.length) notes.unshift("There was no saved Calvana setup when this call was booked.");
  return { prior, possible, notes, rows, state, version };
}

// #292 introduced both Direct and saved edges. The first merge to main
// (995fb602) is an upper bound on eligible legacy data, never proof alone.
const firstRouteRelease = Date.parse("2026-12-21T04:02:00Z");
const legacyIssue = "Magnus couldn’t verify that this setup predates saved calendar routes.";
type AssignmentHistory = Exclude<Awaited<ReturnType<typeof assignmentHistory>>, string>;

async function legacyAssignment(
  ctx: Reader, conn: Connection, history: AssignmentHistory, bookedAt: number,
  form: Mappings["forms"][number], calendarId: string, hostId: string, creation?: OriginalProof["events"][number],
) {
  const { prior, possible, rows, state, version } = history;
  const b = creation?.event.booking;
  if (!prior?.mappings || prior.routes !== undefined || prior.selected !== "calendly" ||
      !(conn.connectedAt <= prior._creationTime && prior._creationTime < bookedAt &&
        prior.changedAt < bookedAt && bookedAt < firstRouteRelease) ||
      prior.mappings.calendars.some((c) => c.programId === null)) return legacyIssue;
  if (!creation || creation.row.fromLog !== false || creation.event.actor?.type !== "prospect" ||
      !b || b.bookedById !== null || b.bookedAt !== bookedAt || !b.submissionId ||
      b.form?.id !== form.formId || b.calendar?.id !== calendarId || b.host?.id !== hostId)
    return "The signed booking doesn’t confirm this form, calendar and host.";
  const mapped = conn.mappings!.calendars.find((c) => c.calendarId === calendarId)!;
  if (mapped.programId !== null && !prior.mappings.calendars.some((c) => c.calendarId === calendarId))
    return "The original setup didn’t assign this calendar to the current program.";

  // The normal bounded interval starts at the booking-time setup. Check
  // its prefix too, using the remaining budget, for a later missing snapshot.
  const setups = () => ctx.db.query("bookingProviderChanges");
  const prefix = await readLiveQueryRows(setups().withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
    q.eq("tenantId", conn.tenantId).eq("reason", "setup").lt("changedAt", prior.changedAt)),
    historyRows - rows.length, state, historyBytes);
  if (prefix.capped || prefix.rows.some((r, i) => {
    const next = prefix.rows[i + 1] ?? prior;
    return r.routes !== undefined || !r.mappings || r.mappings.calendars.some((c) => c.programId === null) ||
      !Number.isSafeInteger(r.version) || r.version < 1 || r.version >= next.version ||
      r.changedAt >= next.changedAt || r._creationTime >= next._creationTime;
  })) return legacyIssue;
  const covered = rows.find((r) => r.reason === "setup" && r.changedAt === conn.approvedAt);
  const latest = covered ?? (await readLiveQueryRows(setups().withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
    q.eq("tenantId", conn.tenantId).eq("reason", "setup").eq("changedAt", conn.approvedAt!)),
    Math.min(1, historyRows - rows.length - prefix.rows.length), state, historyBytes)).rows[0];
  if (state.capped || !latest?.routes || latest.changedAt <= bookedAt || latest.invalidatedAt !== undefined ||
      !Number.isSafeInteger(latest.version) || latest.version <= prior.version || latest.version > version ||
      JSON.stringify(latest.mappings) !== JSON.stringify(conn.mappings))
    return "Check the current Calvana setup. Magnus couldn’t verify the latest approved routes.";
  for (const row of new Set([...possible, latest])) {
    const forms = row.mappings!.forms.filter((f) => f.formId === form.formId);
    if (forms.length !== 1 || forms[0].purpose !== form.purpose || forms[0].handleQuestion !== form.handleQuestion)
      return "A saved review setup doesn’t confirm the original form and Instagram question.";
    if (!row.routes) {
      if (row.changedAt >= firstRouteRelease || row._creationTime >= firstRouteRelease ||
          row.mappings!.calendars.some((c) => c.programId === null)) return legacyIssue;
      continue;
    }
    const edges = row.routes.forms.filter((f) => f.id === form.formId);
    const window = row === latest ? await rosterWindow(ctx, conn, calendarId, Date.now()) : {};
    const hosts = window && effectiveHosts(row, calendarId, window.before);
    if (row.routes.workspaceId !== conn.workspaceId || edges.length !== 1 ||
        new Set(edges[0].calendars).size !== edges[0].calendars.length || !edges[0].calendars.includes(calendarId))
      return "A saved review setup doesn’t confirm the original form and calendar.";
    if (!hosts?.includes(hostId) || new Set(hosts).size !== hosts.length ||
        (mapped.programId === null && hosts.length !== 1))
      return "A saved review setup doesn’t confirm this host on the booked calendar.";
    if (row === latest && (!sameIds(edges[0].calendars, conn.catalog.forms.find((f) => f.id === form.formId)!.calendars) ||
        !samePool(hosts, conn.catalog.calendars.find((c) => c.id === calendarId)!.hosts)))
      return "The approved form or host list changed. Check the current Calvana setup.";
  }
  const digest = await expectedRouteDigest(conn, b);
  if (!digest) return "Refresh Calvana and check the approved form, host list and calendar health.";
  return {
    route: { digest, evidence: [prefix.rows, latest] },
    approvals: { bookingSetupId: prior._id, reviewSetupId: latest._id, receiptId: creation.row._id, routeDigest: digest },
  };
}

// Only a verified original, with one person and one invitation, may fill an
// unrecorded destination by explicit consent. Saved IDs always take priority
// over the labels in an old Inbox proposal.
export async function reviewedOriginalRoute(
  ctx: QueryCtx, conn: Connection, { hostId, calendarId, formId }: Route, bookedAt: number,
  receipt: Pick<Doc<"calvanaReceipts">, "receivedAt" | "proposal" | "fromLog">, version: number,
  source: Pick<OriginalProof, "hasTracking" | "campaign"> & Partial<Pick<OriginalProof, "events">>,
) {
  const current = conn.mappings;
  const closer = current?.hosts.find((h) => h.memberId === hostId);
  const calendar = current?.calendars.find((c) => c.calendarId === calendarId);
  const live = conn.catalog.calendars.find((c) => c.id === calendarId);
  const form = current?.forms.find((f) => f.formId === formId);
  if (!current || !conn.approvedAt || !hostId || !closer || !calendar || !live?.hosts.includes(hostId) ||
      current.hosts.filter((h) => h.memberId === hostId || h.userId === closer.userId).length !== 1 ||
      current.calendars.filter((c) => c.calendarId === calendarId).length !== 1 ||
      (calendar.programId === null && live.hosts.length !== 1) ||
      (formId && (!form || current.forms.filter((f) => f.formId === formId).length !== 1))) return conflict;

  const window = await rosterWindow(ctx, conn, calendarId, bookedAt);
  if (!window) return uncertainRoster;
  const history = await assignmentHistory(ctx, conn, bookedAt, receipt, version);
  if (typeof history === "string") return history;
  const { prior, possible, notes, rows } = history;
  if ((window.before || window.after) && (!prior || !effectiveHosts(prior, calendarId, window.before)))
    return uncertainRoster;
  let exclusion: Exclude<Awaited<ReturnType<typeof reviewTrackedCredit>>, string> | undefined;
  let legacy: Exclude<Awaited<ReturnType<typeof legacyAssignment>>, string>["route"] | undefined;
  for (const row of rows) {
    const atBooking = row._id === prior?._id;
    if (!atBooking && !possible.includes(row)) continue;
    const saved = row.mappings!;
    const edges = row.routes;
    if (edges && edges.workspaceId !== conn.workspaceId)
      return "The original setup belongs to a different Calvana workspace.";
    const hosts = saved.hosts.filter((h) => h.memberId === hostId || h.userId === closer.userId);
    const calendars = saved.calendars.filter((c) => c.calendarId === calendarId);
    if (hosts.length > 1 || calendars.length > 1) return conflict;
    if (hosts.some((h) => h.memberId !== hostId || h.userId !== closer.userId))
      return "A saved Calvana setup assigns this host or closer differently. Check the original assignment.";
    if (calendars.some((c) => c.programId !== calendar.programId))
      return "A saved Calvana setup assigns this calendar to a different program or Direct.";
    if (!atBooking) {
      const missing = "A setup during the original review didn’t record the full closer and program assignment.";
      if ((!hosts.length || !calendars.length) && !notes.includes(missing)) notes.push(missing);
      continue;
    }
    if (!hosts.length) notes.push("The original setup didn’t record a closer for this host.");
    if (!calendars.length) notes.push("The original setup didn’t record a program or Direct assignment for this calendar.");
    const pools = edges?.calendars.filter((c) => c.id === calendarId);
    const bookedHosts = effectiveHosts(row, calendarId, window.before);
    if (form) {
      const forms = saved.forms.filter((f) => f.formId === formId);
      const [old] = forms;
      if (forms.length > 1) return "The original setup lists this form more than once. Review the saved setup.";
      if (!old) {
        if (edges?.forms.some((f) => f.id === formId))
          return "The original setup lists a calendar route for this form without a form assignment.";
        return "The original setup didn’t include this form. Check how this invitation was routed.";
      }
      const issues = [];
      if (old.purpose !== form.purpose) issues.push(old.purpose === "return"
        ? "The original setup used this form for return calls."
        : "The original setup used this form for a different purpose.");
      if (old.handleQuestion !== form.handleQuestion) {
        if (!old.handleQuestion) issues.push("The original setup selected no Instagram question for this form.");
        else if (!form.handleQuestion) issues.push(noInstagramQuestion);
        else issues.push("The original setup used a different Instagram question for this form.");
      }
      const audience = [];
      if (old.shared !== form.shared) audience.push("The form’s sharing settings changed.");
      if (new Set(old.teamIds).size !== old.teamIds.length || new Set(form.teamIds).size !== form.teamIds.length)
        issues.push("A saved setup lists a team more than once for this form.");
      else if (!sameIds(old.teamIds, form.teamIds)) audience.push("The teams assigned to this form changed.");
      const routes = edges?.forms.filter((f) => f.id === formId);
      if (routes) {
        if (routes.length > 1) issues.push("The original setup lists multiple routes for this form.");
        else if (!routes.length || !routes[0].calendars.includes(calendarId))
          issues.push("The original setup doesn’t show this form leading to the booked calendar.");
      }
      if (issues.length) return [...issues, ...audience].join(" ");
      if (audience.length) {
        // Only the signed legacy review can establish a booking-time
        // exclusion when the current audience now includes the team.
        const change = audience.join(" ");
        if (receipt.fromLog !== false) return change + " Check the original signed booking before importing.";
        if (source.hasTracking && !source.campaign)
          return change + " Check the booking source and team credit before importing.";
        const catalog = conn.catalog.forms.filter((f) => f.id === formId);
        if (!form.handleQuestion || form.purpose === "return" || catalog.length !== 1 ||
            conn.catalog.calendars.filter((c) => c.id === calendarId).length !== 1 ||
            catalog[0].calendars.filter((id) => id === calendarId).length !== 1 ||
            (routes ? routes[0].calendars.filter((id) => id === calendarId).length !== 1 : !source.campaign))
          return change + " Check the original form and its route to this calendar.";
        if (source.campaign) {
          if (edges && !bookedHosts?.includes(hostId))
            return change + " The original setup doesn’t confirm this host on the booked calendar.";
          const earlier = edges ? undefined :
            await legacyAssignment(ctx, conn, history, bookedAt, form, calendarId, hostId, source.events?.[0]);
          const result = await reviewTrackedCredit(ctx, conn, bookedAt, source.campaign, old, form, calendarId, closer.userId,
            typeof earlier === "object" ? earlier.approvals : undefined);
          if (typeof earlier === "string")
            return [change, earlier, typeof result === "string" ? result : undefined].filter(Boolean).join(" ");
          if (typeof result === "string") return change + " " + result;
          legacy = earlier?.route;
          exclusion = result;
          const access = result.campaignReview
            ? "The earlier setup was approved while Calendly was selected. It excluded the campaign team when this call was booked. The team has access to the form now."
            : "Neither the original nor the current form settings include the team matched to this campaign.";
          notes.push(change + " " + access + " This import adds no DM credit and leaves access to the form unchanged.");
        } else {
          notes.push(change + " The invitation has no recorded tracking. Importing it leaves access to the form unchanged.");
        }
      }
    }
    if (!pools) {
      notes.push(legacy
        ? "Magnus didn’t save the original route. The signed booking identifies the host and the submission confirms the calendar."
        : "The earlier setup didn’t record which hosts and forms used this calendar.");
      continue;
    }
    if (pools.length !== calendars.length) return incomplete;
    if (pools.length) {
      const pool = bookedHosts;
      if (!pool) return incomplete;
      if (new Set(pool).size !== pool.length || (calendar.programId === null && pool.length !== 1)) return conflict;
      if (!pool.includes(hostId)) return "The booked host wasn’t on the calendar in the original setup.";
      if (!sameIds(pool, live.hosts)) notes.push("The calendar’s host list changed. The booked host is on both lists.");
    }
  }
  // Only the server-side consent digest consumes the bounded change history.
  return { hasPriorSetup: !!prior, assignmentNotes: notes, evidence: rows, exclusion, ...(legacy ? { legacy } : {}) };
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
  const window = await rosterWindow(ctx, conn, calendarId, at);
  if (!window || (commandVersion !== undefined && window.after)) return false;
  const observed = !!(window.before || window.after);
  if (!observed && commandVersion === undefined && at > conn.approvedAt) return true;
  const change = await setupAt(ctx, conn, at, commandVersion);
  if (!change) {
    // An existing installation can have an approved catalog but no version
    // history. Once a setup is saved, never guess at a missing older route.
    return !observed && !(await setupAt(ctx, conn, conn.approvedAt));
  }
  const cutoff = await cutoffAt(ctx, conn, at);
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
  if (!edges) return !observed && change.changedAt === conn.approvedAt;
  if (edges.workspaceId !== conn.workspaceId) return false;
  const approvedHosts = effectiveHosts(change, calendarId, window.before);
  const hosts = conn.catalog.calendars.find((c) => c.id === calendarId)?.hosts;
  if (!approvedHosts || !hosts || (hostId && (!approvedHosts.includes(hostId) || !hosts.includes(hostId)))) return false;
  if (window.after) {
    if (!hostId || !await explainsPoolChange(ctx, conn, window.after, approvedHosts, hosts)) return false;
  } else if (!samePool(approvedHosts, hosts)) return false;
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
