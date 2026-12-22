import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { canonical, predatesImport } from "./cancellation";
import { bindingAtCopy } from "./heldImport";
import type { LinkedLog, LinkedState } from "./linkedHistory";
import { rosterAllowsOriginal, setupAt } from "./routeHistory";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type Tracker = Doc<"calvanaObjects">;
type Meeting = Doc<"meetings">;

// The first schedule reader stored just these four fields on an unlinked
// proposal. A batch can include copies made on either side of that change.
// Compare the whole stored shape. A partially missing label is not legacy.
export function importProposalMatches(
  row: Receipt, after: number, afterHost: string, calendar: string, form?: string,
) {
  const original = { requiresOwner: false, after, afterHost, status: "scheduled" };
  const saved = canonical(row.proposal);
  return saved === canonical(original) ||
    saved === canonical({ ...original, calendar, form, attendance: "upcoming" });
}

const checkCopy = "The original import and its saved schedule copies could not be verified.";
const checkUpdates = "Check the saved booking, video update and confirmation before the host change.";
const checkSetup = "Verify the Calvana setup used when this call was imported.";

// A signed creation can arrive after the administrator imported a schedule
// copy. Only the held video update and optional confirmation can separate
// that creation from a pure chain of host changes.
export async function importedPrefix(
  ctx: QueryCtx, conn: Connection, obj: Tracker, m: Meeting, rows: Receipt[],
) {
  return checkedPrefix(ctx, conn, obj, m, rows, "transfer");
}

// The earlier import must be just as well established before inspecting
// two later moves. A reschedule can never enter the transfer queue here.
export async function inspectMoveImport(
  ctx: QueryCtx, conn: Connection, state: LinkedState, events: NonNullable<LinkedLog["events"]>,
) {
  const prefix = await checkedPrefix(ctx, conn, state.obj, state.meeting, state.rows, "move");
  if (typeof prefix === "string") return prefix;
  if (!matchesImport(events, prefix.bounds, 1)) return checkCopy;
}

async function checkedPrefix(
  ctx: QueryCtx, conn: Connection, obj: Tracker, m: Meeting, rows: Receipt[], nextChange: "transfer" | "move",
) {
  const { baselineAt } = obj;
  const { calvanaCalendarId: calendar, calvanaHostId: host, calvanaFormId: form } = m;
  if (baselineAt === undefined ||
      obj.lastType !== "booking.created" || obj.reviewedThrough !== undefined || obj.linkedReview ||
      obj.driftReceiptId || obj.reviewedSourceDigest || obj.campaignReview || obj.transferThrough !== undefined ||
      obj.prospectId !== m.calvanaProspectId || obj.formId !== m.calvanaFormId ||
      !calendar || !host || m.rescheduledFromMeetingId || m.reassignedFromCloserId || baselineAt >= m.scheduledAt)
    return checkCopy;
  const afterHost = conn.catalog.members.find(member => member.id === host)?.name;
  const calendarName = conn.catalog.calendars.find(c => c.id === calendar)?.name;
  const formName = conn.catalog.forms.find(f => f.id === form)?.name;
  if (!afterHost || !calendarName || (form && !formName)) return checkSetup;
  const copies = rows.filter(r => r.baseline);
  const [copy, extra] = copies.filter(r => r.state === "applied");
  if (!copy || extra || copy.type !== "booking.snapshot" || copy.revision !== -1 ||
      copy.meetingId !== m._id || !copy.snapshotHash || !copy.bindingHash ||
      !copy.reviewedAt || !copy.reviewedBy || copy.receivedAt > copy.reviewedAt || copy.reviewedAt > baselineAt ||
      copy.body || copy.coveredBy) return checkCopy;
  if (copies.some(c => c.type !== "booking.snapshot" || c.waitingFor || c.protectedDelivery ||
      !c.bindingHash || !c.snapshotHash || c.eventId !== `snapshot:${c.subjectId}:${c.snapshotHash}:${c.bindingHash}` ||
      !importProposalMatches(c, m.scheduledAt, afterHost, calendarName, formName) ||
      (c._id !== copy._id && (c.state !== "ignored" || c.coveredBy !== copy._id || c.reviewedBy ||
        c.reviewedAt !== undefined || c.meetingId || c.body || c.revision !== -1 ||
        c.receivedAt > baselineAt || c.occurredAt !== copy.occurredAt))))
    return "A saved schedule copy does not match the approved import.";
  const all = rows.filter(r => !r.baseline && r.protectedDelivery?.kind !== "alias");
  const [created, video, next] = all;
  if (!created || !video || !next || created.type !== "booking.created" || created.state !== "ignored" ||
      created.meetingId !== m._id || created.body || created.revision !== obj.applied ||
      created.occurredAt !== obj.lastEventAt || created.occurredAt !== copy.occurredAt ||
      video.type !== "booking.updated" || video.state !== "held" || video.reason !== predatesImport ||
      video.occurredAt > copy.receivedAt) return nextChange === "move" ? checkCopy : checkUpdates;
  const prefix = next.type === "booking.confirmed" ? [created, video, next] : [created, video];
  // A first transfer may already have reached its exact host hold. The
  // transfer queue verifies that reason separately. Only confirmations
  // belong to this prefix and must still be pending.
  if (nextChange === "move") {
    if (next.type !== "booking.rescheduled" || next.state !== "pending") return checkCopy;
  } else if (next.type === "booking.confirmed" ? next.state !== "pending" :
      next.type !== "booking.host_changed" || (next.state !== "held" && next.state !== "pending")) return checkUpdates;
  if (prefix.some((r, i) =>
      r.revision !== created.revision + i || r.receivedAt < baselineAt || r.fromLog === undefined ||
      r.protectedDelivery || r.proposal || r.coveredBy || r.waitingFor || r.reviewedBy || r.reviewedAt !== undefined ||
      (i && (!r.body || r.meetingId)))) return nextChange === "move" ? checkCopy : checkUpdates;
  const original = await ctx.db.get("users", copy.reviewedBy);
  if (original?.tenantId !== conn.tenantId ||
      !["current", "roster", "earlier"].includes(await bindingAtCopy(ctx, conn, copy))) return checkSetup;
  const setup = await setupAt(ctx, conn, baselineAt);
  // A setup saved while Calendly was selected still binds an approved
  // Calvana import after a switch. The selection is a separate change.
  if (!setup?.mappings || !conn.mappings ||
      !await rosterAllowsOriginal(ctx, conn, calendar, host, baselineAt))
    return "The calendar’s host list at import could not be verified.";
  for (const mappings of [setup.mappings, conn.mappings]) {
    const programs = mappings.calendars.filter(c => c.calendarId === calendar);
    if (programs.length !== 1 || programs[0].programId !== (m.bookingProgramId ?? null))
      return "The program on the imported call does not match its saved calendar assignment.";
    if (form) {
      const route = mappings.forms.filter(f => f.formId === form);
      const saved = setup.mappings.forms.find(f => f.formId === form);
      if (route.length !== 1 || route[0].purpose !== saved?.purpose ||
          route[0].handleQuestion !== saved.handleQuestion) return checkSetup;
    }
  }
  const assigned = setup.mappings.hosts.filter(h => h.memberId === host);
  if (assigned.length !== 1 || assigned[0].userId !== m.assignedCloserId)
    return "The original closer does not match the host mapping saved at import.";
  const through = prefix.at(-1)!;
  const anchor = through.occurredAt <= baselineAt ? through : video;
  return { copy, prefix, anchor, through, bounds: {
    baselineAt, receivedAt: copy.receivedAt, snapshot: copy.snapshotHash, revision: anchor.revision,
    earlier: copies.filter(c => c._id !== copy._id).map(c => ({ at: c.receivedAt, hash: c.snapshotHash! })),
  } };
}

export type ImportedPrefix = Exclude<Awaited<ReturnType<typeof importedPrefix>>, string>;

// Metadata alone is insufficient. Check the exact invite that existed
// when the provider read started and the cut between import and delivery.
export function matchesImport(
  events: NonNullable<LinkedLog["events"]>, bounds: ImportedPrefix["bounds"], end: number,
) {
  const matches = events.filter(f => f.at <= bounds.receivedAt && f.snapshot === bounds.snapshot);
  if (matches.length !== 1 || matches[0].revision !== bounds.revision || (end !== 1 && end !== 2)) return false;
  if (bounds.earlier.some(c => !events.some(f =>
    f.at <= c.at && f.revision <= bounds.revision && f.snapshot === c.hash))) return false;
  const types = ["booking.created", "booking.updated", "booking.confirmed"];
  return events.every((f, i) => (f.revision <= bounds.revision) === (f.at <= bounds.baselineAt) &&
    (i > end || (f.type === types[i] && !!f.review && !f.review.issue && f.slot === matches[0].slot)));
}

// Check booking already has the bounded receipt set and authenticated
// history. Explain the import boundary without claiming work, disclosing
// private evidence or re-reading Calvana. A claim alone proves no outcome.
export async function transferImportMessage(
  ctx: QueryCtx, conn: Connection, state: LinkedState, log: LinkedLog, verifiedReceipts: number,
) {
  if (!log.events || state.obj.transferThrough !== undefined) return;
  const { obj, meeting, rows } = state;
  const open = rows.filter(r => r.state === "pending" || r.state === "held");
  if (open[0]?.type !== "booking.updated" || open[0].state !== "held" || open[0].reason !== predatesImport ||
      !open.some(r => r.type === "booking.host_changed") ||
      open.some(r => r.protectedDelivery || r.reviewedBy || r.waitingFor) ||
      open.slice(1).some((r, i) => r.type !== "booking.host_changed" && (i !== 0 || r.type !== "booking.confirmed")))
    return;
  const prefix = await importedPrefix(ctx, conn, obj, meeting, rows);
  if (typeof prefix === "string") return prefix;
  if (verifiedReceipts !== prefix.prefix.length || !matchesImport(log.events, prefix.bounds, verifiedReceipts - 1))
    return "Calvana’s history does not verify every schedule copy and update at import.";
  return open.some(r => r.type === "booking.host_changed" && r._id === obj.transferAttempt?.receipt)
    ? "Magnus started checking the host change. The imported call still has its original assignment."
    : "The import history matches. Magnus has not started verifying this host change.";
}
