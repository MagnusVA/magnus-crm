import { ConvexError, v, type ObjectType } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "../_generated/server";
import { isInternalUtm } from "../lib/attribution/resolveAttribution";
import { getCalvana, requireBookingAdmin, selectedProvider } from "../lib/bookingProvider";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { normalizePhone } from "../lib/normalization";
import { sha256Hex } from "../lib/secretBox";
import { holdKeyFor } from "../pipeline/holdOrder";
import { requireIdentity } from "../requireIdentity";
import { providerError, request } from "./api";
import type { OriginalProof } from "./bookingHistory";
import { inspectBookingIdentity } from "../leads/identityResolution";
import { blockedReason } from "../pipeline/blocked";
import {
  bookingInputs, OUTSIDE_BOOKING_WINDOW, PROSPECT_MISMATCH, safeTags, SUBMISSION_ROUTE_MISMATCH, type ReviewedTarget,
} from "./bookings";
import { approved, roster, routeIssue } from "./catalog";
import { CalvanaError } from "./client";
import { parseCalvanaBooking, type CalvanaBooking } from "./events";
import { objectState, retainedCreation } from "./inbox";
import { optionalImport, outstandingCreate } from "./inboxQueue";
import { firstCalvanaActivation, reviewedOriginalRoute, rosterAllowsOriginal, routeStillMatches, setupAt } from "./routeHistory";
import { uncertainRoster } from "./rosterHistory";
import type { BookingTimeExclusion } from "./trackedCredit";
import { adoptSnapshot, page } from "./sync";

type Row = {
  id: string;
  start: number;
  host: string;
  calendar: string;
  closer?: string;
  program?: string;
  source: "event" | "snapshot";
  key?: string;
  issue?: string;
};
type Preview = { after: number; cutover: number; cursor: string | null; rows: Row[] };
type Result = { imported: boolean; issue?: string };
type Receipt = Doc<"calvanaReceipts">;
type Candidate = {
  row: Row; copies: Receipt[]; signed?: { receipt: Receipt; raw: string };
  hasPriorSetup?: boolean; assignmentNotes?: string[];
  exclusion?: { closerMemberId: Id<"teamMembers">; sourceDigest: string; campaignReview?: BookingTimeExclusion };
  routeDigest?: string;
};

export const connection = {
  tenantId: v.id("tenants"), userId: v.id("users"), generation: v.number(), workspaceId: v.string(),
  rosterAt: v.optional(v.number()),
};

export async function activeSetup(ctx: QueryCtx, tenant: Doc<"tenants">) {
  const conn = await getCalvana(ctx, tenant._id);
  if (tenant.status !== "active" || selectedProvider(tenant) !== "calvana" ||
      !conn?.mappings || !approved(conn) || conn.syncError) return null;
  return { conn, setup: conn.mappings };
}

export async function scope(ctx: QueryCtx, expected?: ObjectType<typeof connection>) {
  const current = await availableScope(ctx, expected);
  if (!current) throw new ConvexError("Check the Calvana connection and confirm the setup in Booking before continuing.");
  return current;
}

// A check already in flight can lose its setup. Losing Booking access
// still throws, even if the setup also changed.
export async function availableScope(ctx: QueryCtx, expected?: ObjectType<typeof connection>) {
  const { tenant, userId } = await requireBookingAdmin(ctx);
  const active = await activeSetup(ctx, tenant);
  if (!active) return null;
  const { conn, setup } = active;
  if (expected && (expected.userId !== userId || expected.tenantId !== tenant._id ||
      expected.workspaceId !== conn.workspaceId || expected.generation !== conn.generation)) {
    throw new ConvexError("The Calvana connection changed. Check upcoming calls again.");
  }
  const cutover = await firstCalvanaActivation(ctx, conn);
  return {
    conn, setup, version: tenant.bookingProviderVersion ?? 0, cutover,
    actor: { tenantId: tenant._id, userId, workspaceId: conn.workspaceId, generation: conn.generation,
      ...(conn.rosterAt === undefined ? {} : { rosterAt: conn.rosterAt }) },
  };
}

type Scope = Awaited<ReturnType<typeof scope>>;
export const source = internalQuery({
  args: {},
  handler: async (ctx) => {
    const { conn, actor, cutover, version } = await scope(ctx);
    return { conn, actor, cutover, version };
  },
});

export async function queued(ctx: QueryCtx, tenantId: Id<"tenants">, email?: string, rawPhone?: string,
  except?: Id<"calvanaReceipts">) {
  const emailKey = await holdKeyFor(tenantId, email);
  const phone = rawPhone && normalizePhone(rawPhone);
  const key = emailKey ?? (phone && await sha256Hex(tenantId + ":" + phone));
  if (!key) return true;
  if (emailKey && await ctx.db.query("webhookDeliveries")
    .withIndex("by_tenantId_and_holdKey_and_occurredAt", (q) =>
      q.eq("tenantId", tenantId).eq("holdKey", emailKey)).first()) return true;
  for (const state of ["pending", "held"] as const) {
    const waiting = await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_identityKey_and_state", (q) =>
      q.eq("tenantId", tenantId).eq("identityKey", key).eq("state", state)).take(except ? 2 : 1);
    if (waiting.some((r) => r._id !== except)) return true;
  }
  return false;
}

// Only an unchanged, unreviewed creation can take precedence over snapshots.
// Other signed history must go through the individual Inbox review.
async function original(conn: Scope["conn"], receipt: Receipt, b: CalvanaBooking) {
  if (receipt.fromLog !== false || receipt.type !== "booking.created" || receipt.reason !== OUTSIDE_BOOKING_WINDOW ||
      receipt.state !== "held" || receipt.baseline || !receipt.body || receipt.waitingFor ||
      receipt.reviewedAt !== undefined || receipt.reviewedBy || receipt.meetingId || receipt.coveredBy ||
      receipt.proposal?.requiresOwner !== false || receipt.proposal.fromId) return;
  const original = await retainedCreation(conn, receipt);
  if (original && JSON.stringify(original.booking) === JSON.stringify(b))
    return { receipt, raw: original.raw };
}

const issues = {
  instagram: "The Instagram handle matches someone in Magnus. Review their calls before linking this appointment.",
  email: "The email already belongs to someone in Magnus. Check their existing calls.",
  phone: "The phone already belongs to someone in Magnus. Verify the person and their calls.",
  phoneChange: "The phone matches someone in Magnus with a different email. Verify whether this is the same person.",
  existing: "This person is already in Magnus. Check their existing calls.",
  conflict: "The contact details conflict or match more than one person. Review the identifiers in Magnus.",
  similar: "Someone in Magnus has a similar name and the same email domain. Check for a duplicate.",
  withheld: "A previous review assigned this phone to someone else. Verify the contact details.",
  prospect: "This Calvana prospect is already linked in Magnus. Check their calls and form history.",
  incomplete: "The prospect history could not be verified. Check the prospect in Calvana.",
  submission: "The form submission does not match this booking. Check the submitted form, calendar and person.",
  handle: "Check the Instagram question and its full answer in Calvana before matching this person.",
  changed: "The appointment history changed. Check booking history and review the latest entry.",
  review: "Check this booking in Calvana and look for pending changes in the Magnus Inbox.",
} as const;

// Worker errors can contain private identity evidence. Only translate known
// business outcomes, and let authentication, transport and unexpected errors surface.
export function workerIssue(reason?: string) {
  switch (reason) {
    case "phone_match_new_email": return issues.phoneChange;
    case "identity_conflict":
    case "invalid_identity_relationship":
    case "The submitted identifiers match different people.": return issues.conflict;
    case "This person already exists in Magnus.": return issues.existing;
    case "Review the similar person before importing.": return issues.similar;
    case "A prior review reserved this phone for someone else.": return issues.withheld;
    case PROSPECT_MISMATCH:
    case SUBMISSION_ROUTE_MISMATCH:
    case "Submission and call do not match.":
    case "The form and booking identify different people.": return issues.submission;
    case "Check the complete form answers before matching this booking.":
    case "Review the configured social handle question before using it for identity.": return issues.handle;
    default: return issues.review;
  }
}

export function rejectedBooking(error: unknown) {
  const reason = blockedReason(error);
  if (reason) return workerIssue(reason);
  if (error instanceof ConvexError && typeof error.data === "string" && error.data.startsWith("Hold: "))
    return workerIssue(error.data.slice(6));
}

export async function personIssue(ctx: QueryCtx, conn: Scope["conn"], b: CalvanaBooking,
  route: Scope["setup"]["forms"][number] | undefined, reviewedLead?: Id<"leads">) {
  const { tenantId } = conn;
  const prospectId = b.prospect!.id;
  try {
    const { submission, identity } = await bookingInputs(ctx, conn, b, route);
    if (submission && submission.workspaceId !== conn.workspaceId) return issues.submission;
    if (submission && !submission.deleted && submission.leadId) return issues.prospect;
    const { match, conflicts, withholdPhone, potentialDuplicateLeadId } = await inspectBookingIdentity(ctx, identity);
    if (conflicts?.length) return issues.conflict;
    if (withholdPhone) return issues.withheld;
    if (reviewedLead) {
      if (match?.lead._id !== reviewedLead) return issues.conflict;
    } else if (match) return match.via === "social_handle" ? issues.instagram : issues[match.via];
    if (potentialDuplicateLeadId) return issues.similar;
  } catch (error) {
    const issue = rejectedBooking(error);
    if (issue) return issue;
    throw error;
  }

  // A prospect or an earlier form can be linked before the person's first
  // meeting. An orphaned meeting is evidence too, even without a readable deal.
  const prospect = await objectState(ctx, tenantId, prospectId);
  if (prospect && (prospect.workspaceId !== conn.workspaceId || prospect.deleted || prospect.spam)) return issues.incomplete;
  if (prospect?.leadId || await ctx.db.query("meetings")
    .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
      q.eq("tenantId", tenantId).eq("calvanaProspectId", prospectId)).first()) return issues.prospect;
  const related = await readLiveQueryRows(ctx.db.query("calvanaObjects")
    .withIndex("by_tenantId_and_prospectId", (q) =>
      q.eq("tenantId", tenantId).eq("prospectId", prospectId)), 50);
  if (related.capped || related.rows.some((r) => r.workspaceId !== conn.workspaceId)) return issues.incomplete;
  if (related.rows.some((r) => r.leadId || r.meetingId)) return issues.prospect;
}

export async function assess(ctx: QueryCtx, s: Scope, b: CalvanaBooking,
  reviewFor?: { leadId: Id<"leads">; proof?: OriginalProof }): Promise<Candidate | null> {
  const { conn, setup, version, cutover, actor } = s;
  const { leadId: reviewedLead, proof } = reviewFor ?? {};
  const { tenantId } = conn;
  const { id, startAt, bookedAt, prospect } = b;
  if (b.status !== "scheduled" || !startAt || (!proof?.elapsed && startAt <= Date.now()) ||
      (bookedAt !== undefined && bookedAt >= cutover)) return null;
  const obj = proof?.tracking ?? await objectState(ctx, tenantId, id);
  if (obj?.canceledBeforeImport || obj?.meetingId || await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId",
    (q) => q.eq("tenantId", tenantId).eq("calvanaBookingId", id)).first()) return null;

  const { rows: receipts, capped } = proof ? { rows: proof.rows, capped: false } : await readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", id)), 50);
  const copies = receipts.filter((r) => r.baseline);
  // Only the verified history can account for equivalent, covered deliveries.
  const events = receipts.filter((r) => !r.baseline && !(proof && r.protectedDelivery?.kind === "alias"));
  const member = conn.catalog.members.find((m) => m.id === b.host?.id);
  const calendar = conn.catalog.calendars.find((c) => c.id === b.calendar?.id);
  const route = setup.forms.find((f) => f.formId === b.form?.id);
  const people = await roster(ctx, tenantId);
  const closerId = setup.hosts.find((m) => m.memberId === member?.id)?.userId;
  const closer = people.closers.find((c) => c.id === closerId && !c.pending);
  const programId = setup.calendars.find((c) => c.calendarId === calendar?.id)?.programId;
  const program = programId === null ? "Direct · unassigned" : people.programs.find((p) => p.id === programId)?.name;
  const row: Row = {
    id, start: startAt, host: b.host?.name || member?.name || "Unknown host",
    calendar: b.calendar?.name || calendar?.name || "Unknown calendar",
    closer: closer?.name, program, source: events.length ? "event" : "snapshot",
  };
  const review = (issue: string): Candidate => ({ row: { ...row, issue }, copies: [] });
  if (!bookedAt) return review("Check when this call was booked in Calvana. Its booking date is missing.");
  if (!prospect || !b.endAt || b.endAt <= startAt || b.truncated ||
      isInternalUtm(safeTags(b)) || route?.purpose === "return")
    return review("Check the call details and any original follow-up link individually.");
  if (proof?.elapsed) {
    if (!reviewedLead || programId !== null || b.endAt > Date.now() ||
        b.attendance !== "conducted" || b.outcome?.status !== "conducted" || b.outcome.recordedBy !== "system")
      return review("Only an ended Direct call with verified attendance can be reviewed here.");
  } else if (b.outcome || (b.attendance && b.attendance !== "upcoming")) {
    return review("Check the call details and any original follow-up link individually.");
  }
  if (!calendar?.active || !program || (programId === null && calendar.hosts.length !== 1) ||
      !member?.active || !member.takesCalls || !member.pickable || !closer || !calendar.hosts.includes(member.id) ||
      (b.form && (!route || !conn.catalog.forms.find((f) => f.id === b.form?.id)?.calendars.includes(calendar.id))))
    return review("Check the calendar, program and closer in the Calvana setup.");
  const issue = route && routeIssue(conn.catalog, setup, people, route);
  if (issue) return review(issue);
  // Calls predating the first setup use the displayed mapping. A known,
  // conflicting earlier assignment cannot be overwritten by a batch.
  const destination = { calendarId: calendar.id, hostId: member.id, formId: b.form?.id };
  const assignment = proof && reviewedLead
    ? await reviewedOriginalRoute(ctx, conn, destination, bookedAt, proof.events[0].row, version, proof)
    : undefined;
  if (typeof assignment === "string") return review(assignment);
  const hasPriorSetup = assignment?.hasPriorSetup ?? !!await setupAt(ctx, conn, bookedAt);
  if (!assignment && !hasPriorSetup && !await rosterAllowsOriginal(ctx, conn, calendar.id, member.id, bookedAt))
    return review(uncertainRoster);
  if (!assignment && hasPriorSetup && !await routeStillMatches(ctx, conn, destination, bookedAt))
    return review("The original host or program assignment may have changed.");
  // Older times can already have passed after a move. Eligibility depends
  // on the live slot. Only untouched copies may be covered by its import.
  if (capped || receipts.some((r) => r.workspaceId !== conn.workspaceId) ||
      copies.some((r) => !optionalImport(r, Infinity, !!reviewedLead)))
    return review("Check the existing Inbox reviews for this booking.");
  if (reviewedLead && !proof && (obj || events.length || !copies.length))
    return review("Only an unlinked schedule copy can be imported here.");
  const signed = !proof && events.length === 1 ? await original(conn, events[0], b) : undefined;
  if (proof) {
    if (!reviewedLead || obj?.subjectId !== id || !events.length || events.length !== proof.events.length)
      return review("Check the original booking and its changes in the Inbox.");
  } else if (obj || events.length) {
    if (!signed || !obj || obj.workspaceId !== conn.workspaceId || obj.applied !== -1 ||
        obj.observed !== signed.receipt.revision || obj.deleted || obj.driftReceiptId || obj.baselineAt)
      return review("Check the original booking and its changes in the Inbox.");
  }
  if (await outstandingCreate(ctx, tenantId) || await ctx.db.query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("providerBookingId", id)).first())
    return review("Resolve the outstanding staff booking request first.");
  if (await queued(ctx, tenantId, prospect.email, prospect.phone, proof?.events[0].row._id))
    return review("Check the contact details or pending bookings for this person.");
  const person = await personIssue(ctx, conn, b, route, reviewedLead);
  if (person) return review(person);
  if (!reviewedLead && await ctx.db.query("meetings").withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt",
    (q) => q.eq("tenantId", tenantId).eq("assignedCloserId", closer.id).eq("scheduledAt", startAt)).first())
    return review("This closer already has a call at the same time.");

  row.key = await sha256Hex(JSON.stringify([
    actor.tenantId, actor.userId, actor.workspaceId, actor.generation, cutover, version, conn.approvedAt,
    ...(conn.rosterAt === undefined ? [] : [conn.rosterAt]),
    b, row, closer.id, programId, receipts.map((r) => [r._id, r.eventId, r.snapshotHash, r.bindingHash]),
    ...(assignment ? [assignment, route, calendar.hosts] : []),
  ]));
  return { row, copies, signed, hasPriorSetup, assignmentNotes: assignment?.assignmentNotes,
    exclusion: assignment?.exclusion, routeDigest: assignment?.legacy?.digest };
}

const read = { ...connection, raw: v.string() };
export const inspect = internalQuery({
  args: { ...read, version: v.number(), cutover: v.number() },
  handler: async (ctx, args): Promise<Row | null> => {
    const current = await scope(ctx, args);
    if (args.version !== current.version || args.cutover !== current.cutover || args.rosterAt !== current.conn.rosterAt)
      throw new ConvexError("The setup changed. Check upcoming calls again.");
    const result = await assess(ctx, current, parseCalvanaBooking(JSON.parse(args.raw)));
    return result?.row ?? null;
  },
});

// One prospect can have calls on different pages. When the first page is
// incomplete, ask Calvana for all calls for the page's candidates together.
// Repeat for one prospect on confirmation, without returning contact IDs.
async function uniqueBookings(
  ctx: ActionCtx, conn: Scope["conn"], candidates: CalvanaBooking[],
  after: number, cutover: number, completePage?: CalvanaBooking[],
) {
  const ids = new Set(candidates.map((b) => b.prospect?.id).filter(Boolean));
  const unique = new Set<string>();
  if (!ids.size) return unique;
  let calls = completePage;
  if (!calls) {
    const result = page.parse(await request(ctx, conn, "/bookings", {
      query: {
        prospect_id: [...ids].join(","), start_after: new Date(after).toISOString(),
        status: "scheduled", sort: "start_at", limit: 100,
      },
    }));
    if (result.has_more) return unique;
    calls = result.data.map(parseCalvanaBooking);
  }
  for (const candidate of candidates) {
    const matches = calls.filter((b) => b.prospect?.id === candidate.prospect?.id &&
      b.status === "scheduled" && b.startAt && b.startAt > after &&
      (b.bookedAt === undefined || b.bookedAt < cutover));
    // The prospect lookup can also reveal a move since the first read.
    const reviewed = JSON.stringify(candidate);
    if (matches.length && matches.every((b) => JSON.stringify(b) === reviewed)) unique.add(candidate.id);
  }
  return unique;
}

const multiple = "Check Calvana for a changed appointment or more than one upcoming call for this person.";

export const preview = action({
  args: { after: v.optional(v.number()), cursor: v.optional(v.string()) },
  handler: async (ctx, { after = Date.now(), cursor }): Promise<Preview> => {
    await requireIdentity(ctx);
    if (!Number.isSafeInteger(after) || after > Date.now() || after < Date.now() - 3_600_000 ||
        (cursor !== undefined && (!cursor || cursor.length > 20_000)))
      throw new ConvexError("Start a new check for upcoming calls.");
    const { conn, actor, version, cutover } = await ctx.runQuery(internal.calvana.upcoming.source, {});
    try {
      const result = page.parse(await request(ctx, conn, "/bookings", {
        query: { start_after: new Date(after).toISOString(), status: "scheduled", sort: "start_at", limit: 20, cursor },
      }));
      if (result.data.length > 20 || (result.has_more && (!result.next_cursor || result.next_cursor === cursor)))
        throw new ConvexError("Calvana returned an incomplete list. Check again.");
      const calls = result.data.map(parseCalvanaBooking);
      const seen = new Set<string>();
      const rows: Row[] = [];
      const candidates: CalvanaBooking[] = [];
      for (const [index, b] of calls.entries()) {
        if (seen.has(b.id) || (b.bookedAt && b.bookedAt >= cutover)) continue;
        seen.add(b.id);
        const row = await ctx.runQuery(internal.calvana.upcoming.inspect, {
          ...actor, version, cutover, raw: JSON.stringify(result.data[index]),
        });
        if (row) rows.push(row);
        if (row?.key) candidates.push(b);
      }
      const unique = await uniqueBookings(ctx, conn, candidates, after, cutover,
        !cursor && !result.has_more ? calls : undefined);
      for (const row of rows) {
        if (row.key && !unique.has(row.id)) {
          delete row.key;
          row.issue = multiple;
        }
      }
      return { rows, after, cutover, cursor: result.has_more ? result.next_cursor : null };
    } catch (e) {
      throw providerError(e);
    }
  },
});

const approval = { id: v.string(), key: v.string() };
const stale = "This call or its setup changed. Check upcoming calls again.";
function rollback(issue: (typeof issues)[keyof typeof issues]): never {
  throw new ConvexError({ kind: "upcoming_rejected", issue });
}

export async function commitCandidate(
  ctx: MutationCtx, current: Scope, raw: string, checked: Candidate, target?: ReviewedTarget,
): Promise<Id<"meetings">> {
  const { generation, tenantId, userId } = current.actor;
  const { copies, signed, row } = checked;
  if (target && signed) rollback(issues.changed);
  const at = Date.now();
  const id: Id<"calvanaReceipts"> | null = signed?.receipt._id ??
    await ctx.runMutation(internal.calvana.sync.observe, { tenantId, generation, raw, at });
  if (!id) rollback(issues.changed);
  await ctx.db.patch("calvanaReceipts", id, {
    state: "pending", reviewedBy: userId, reviewedAt: at, reason: undefined,
    ...(signed && { proposalRosterAt: current.conn.rosterAt, proposal: {
      ...signed.receipt.proposal!, afterCloser: row.closer, program: row.program, setupVersion: current.version,
    } }),
  });
  if (signed) {
    await ctx.runMutation(internal.calvana.inbox.commit, { id, generation, raw: signed.raw, importUpcoming: true });
  } else {
    await adoptSnapshot(ctx, { id, generation, raw, importUpcoming: !target }, target);
  }
  // Both workers can return after holding an item. Throw to roll back the
  // entire invitation, including a freshly observed snapshot and CRM writes.
  const applied = await ctx.db.get("calvanaReceipts", id);
  if (applied?.state !== "applied" || !applied.meetingId) rollback(workerIssue(applied?.reason));
  for (const copy of copies) {
    if (copy._id !== id) await ctx.db.patch("calvanaReceipts", copy._id, { state: "ignored", coveredBy: id });
  }
  return applied.meetingId;
}

export const commitOne = internalMutation({
  args: { ...read, ...approval },
  handler: async (ctx, args): Promise<Result> => {
    const current = await scope(ctx, args);
    if (args.rosterAt !== current.conn.rosterAt) return { imported: false, issue: stale };
    const b = parseCalvanaBooking(JSON.parse(args.raw));
    const checked = b.id === args.id ? await assess(ctx, current, b) : null;
    if (!checked || checked.row.key !== args.key)
      return { imported: false, issue: checked?.row.issue ?? stale };

    await commitCandidate(ctx, current, args.raw, checked);
    return { imported: true };
  },
});

export const applyOne = action({
  args: approval,
  handler: async (ctx, { id, key }): Promise<Result> => {
    await requireIdentity(ctx);
    if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[a-f0-9]{64}$/.test(key))
      throw new ConvexError("Check upcoming calls before importing.");
    const { conn, actor, cutover } = await ctx.runQuery(internal.calvana.upcoming.source, {});
    try {
      const item = await request(ctx, conn, "/bookings/" + encodeURIComponent(id));
      const booking = parseCalvanaBooking(item);
      if (booking.id !== id || booking.status !== "scheduled" || !booking.startAt || booking.startAt <= Date.now())
        return { imported: false, issue: stale };
      if (!(await uniqueBookings(ctx, conn, [booking], Date.now(), cutover)).has(id))
        return { imported: false, issue: multiple };
      const raw = JSON.stringify(item);
      return await ctx.runMutation(internal.calvana.upcoming.commitOne, { ...actor, raw, id, key });
    } catch (e) {
      if (e instanceof CalvanaError && e.status === 404 && e.code === "resource_not_found")
        return { imported: false, issue: "Calvana no longer lists this booking. Check its invitation." };
      const issue = rejectedBooking(e);
      if (issue) return { imported: false, issue };
      if (e instanceof ConvexError && e.data?.kind === "upcoming_rejected" && Object.values(issues).includes(e.data.issue))
        return { imported: false, issue: e.data.issue };
      throw providerError(e);
    }
  },
});
