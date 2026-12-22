import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { sha256Hex } from "../lib/secretBox";
import { historyIssue, retention, type EventCheck } from "./bookingHistory";
import { bookingFields, canonical } from "./cancellation";
import type { CalvanaBooking } from "./events";
import { objectState } from "./inbox";
import { optionalImport } from "./inboxQueue";
import { savedSlot, type LinkedLog } from "./linkedHistory";
import { repairContext, sameSlot } from "./sync";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;

// An unlinked snapshot has no object on which to save driftReceiptId.
// A later live creation can therefore leave the original proposal behind.
// Reconstruct only the saved no-object context, never an earlier payload.
export async function bindingAtCopy(ctx: QueryCtx, conn: Connection, copy: Receipt): Promise<keyof typeof context> {
  const { tenantId, workspaceId } = conn;
  const { subjectId: id, bindingHash, snapshotHash } = copy;
  if (!bindingHash || !snapshotHash || copy.eventId !== "snapshot:" + id + ":" + snapshotHash + ":" + bindingHash)
    return "invalid";
  const request = await ctx.db.query("bookingCommands").withIndex("by_tenantId_and_providerBookingId",
    q => q.eq("tenantId", tenantId).eq("providerBookingId", id)).first();
  if (request) return "request";
  const rosterAt = copy.proposalRosterAt;
  if (conn.rosterAt !== undefined || rosterAt !== undefined) {
    if (conn.rosterAt === undefined) return "unknown";
    const last = await ctx.db.query("calvanaRosterChanges")
      .withIndex("by_tenantId_and_workspaceId_and_acceptedAt", q => q.eq("tenantId", tenantId)
        .eq("workspaceId", workspaceId).lte("acceptedAt", copy._creationTime)).order("desc").first();
    if (last?.acceptedAt !== rosterAt || (last && (last.acceptedAt > conn.rosterAt ||
        last.acceptedAt === Math.floor(copy._creationTime) || last.generation > conn.generation))) return "unknown";
  }
  if (conn.approvedAt && conn.approvedAt <= copy._creationTime &&
      (await repairContext(ctx, { ...conn, rosterAt }, { id }, null)).binding === bindingHash)
    return rosterAt === conn.rosterAt ? "current" : "roster";

  // receivedAt is the start of a provider read. The insertion can use a
  // different setup. Never search older approvals for one that happens to fit.
  const [setup, prior] = await ctx.db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_reason_and_changedAt", q => q.eq("tenantId", tenantId).eq("reason", "setup")
      .lte("changedAt", copy._creationTime)).order("desc").take(2);
  if (!setup?.mappings || setup.routes?.workspaceId !== workspaceId || setup.routes.generation !== conn.generation ||
      setup.changedAt === prior?.changedAt || setup.changedAt >= (conn.approvedAt ?? 0)) return "unknown";
  const versions = await ctx.db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_reason_and_version", q => q.eq("tenantId", tenantId).eq("reason", "setup")
      .eq("version", setup.version)).take(2);
  if (versions.length !== 1 || versions[0]._id !== setup._id) return "unknown";
  const then = { ...conn, approvedAt: setup.changedAt, mappings: setup.mappings, rosterAt };
  return (await repairContext(ctx, then, { id }, null)).binding === bindingHash ? "earlier" : "unknown";
}

export async function heldImportState(ctx: QueryCtx, conn: Connection, id: string) {
  const { tenantId, workspaceId } = conn;
  const obj = await objectState(ctx, tenantId, id);
  if (!obj?.meetingId || obj.workspaceId !== workspaceId || obj.baselineAt !== undefined) return;
  const copy = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", q =>
      q.eq("tenantId", tenantId).eq("subjectId", id).eq("state", "held").eq("revision", -1)).first();
  if (!copy?.baseline || copy.type !== "booking.snapshot" || copy.workspaceId !== workspaceId ||
      copy.proposal?.requiresOwner !== false || copy.proposal.fromId) return;
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", q => q.eq("tenantId", tenantId).eq("subjectId", id)), 50);
  if (rows.some(r => r.workspaceId !== workspaceId)) return;
  const creation = rows.find(r => !r.baseline && r.type === "booking.created" &&
    r.state === "applied" && r.meetingId === obj.meetingId);
  if (!creation) return;
  const calls = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId", q =>
    q.eq("tenantId", tenantId).eq("calvanaBookingId", id)).take(2);
  const meeting = calls.find(m => m._id === obj.meetingId && m.bookingProvider === "calvana");
  if (!meeting) return;
  const deal = await ctx.db.get("opportunities", meeting.opportunityId);
  if (deal?.tenantId !== tenantId || (obj.leadId && obj.leadId !== deal.leadId)) return;
  const lead = await ctx.db.get("leads", deal.leadId);
  if (lead?.tenantId !== tenantId) return;
  const binding = await bindingAtCopy(ctx, conn, copy);
  const stamp = await sha256Hex(canonical([conn._id, conn.generation, conn.approvedAt,
    ...(conn.rosterAt === undefined ? [] : [conn.rosterAt]), conn.mappings, conn.catalog,
    obj, rows, capped, calls, deal, lead._id, binding]));
  return { stamp, capped, obj, rows, copy, creation, meeting, deal, lead, unique: calls.length === 1, binding };
}

const context = {
  current: "The copy matches the current setup with no booking linked at capture.",
  roster: "The copy matches an earlier roster check under the same approval. No booking was linked then.",
  earlier: "The copy matches an earlier approved setup with no booking linked at capture.",
  invalid: "The saved copy reference and its recorded fields disagree.",
  request: "A booking request exists. Check its history separately.",
  unknown: "Magnus could not verify the setup used for the unlinked copy.",
};

export async function compareHeldImport(
  conn: Connection, b: CalvanaBooking, raw: unknown, log: LinkedLog, state: Awaited<ReturnType<typeof heldImportState>>,
) {
  const changes: string[] = [];
  const result = (message: string, match?: { revision: number; through: number }) => ({
    check: { verified: false, message, changes } satisfies EventCheck, match,
  });
  if (!state || log.stamp !== state.stamp)
    return result("The saved booking history changed during this check. Check the booking again.");
  if (state.capped) return result(historyIssue("large"));
  const { copy, obj, rows, meeting, unique, creation, binding } = state;
  const original = optionalImport(copy, Number.MAX_SAFE_INTEGER) && !copy.protectedDelivery;
  changes.push(original ? "The original import proposal has no recorded review or attempt." :
    "The copy needs a separate check of its saved proposal or earlier review.");
  changes.push(context[binding]);
  changes.push("The copy did not retain full answers, tracking, guests, video or confirmation. Earlier values cannot be compared.");
  const { events } = log;
  if (!events) return result(log.endpoint);
  const matches = events.filter(e => e.snapshot === copy.snapshotHash);
  changes.push(matches.length === 1 ? "The saved booking fields, including the update time, match revision " +
    matches[0].revision + "." : matches.length ? "The saved booking fields match more than one revision." :
    "No revision matches the saved booking fields and update time.");
  const real = rows.filter(r => !r.baseline);
  if (!unique || rows.length !== real.length + 1 || obj.driftReceiptId || obj.linkedConflict || obj.linkedReview ||
      obj.deleted || obj.canceledBeforeImport || obj.cancellationReviewId || obj.campaignReview || obj.reviewedSourceDigest ||
      obj.reviewedThrough !== undefined || obj.observed !== obj.applied || rows.some(r => r.waitingFor || r.coveredBy) ||
      real.some(r => r.body || r.state !== "applied" || r.meetingId !== meeting._id || r.protectedDelivery ||
        r.reviewedBy || r.reviewedAt !== undefined || r.proposal))
    return result("Check additional work, reviews or meeting links for this booking. The copy stays on hold.");
  if (!log.terminal) return result(log.endpoint);
  if (log.terminal !== await sha256Hex(canonical(bookingFields(raw))))
    return result("The invitation changed during this check. Check the booking again.");
  const sequence = ["booking.created", "booking.updated", "booking.confirmed"];
  const slot = await savedSlot(meeting);
  if (real.length !== events.length || real[0]._id !== creation._id || events.length !== sequence.length ||
      new Set(events.map(e => e.id)).size !== events.length || obj.applied !== events.at(-1)?.revision ||
      obj.lastType !== events.at(-1)?.type || obj.lastEventAt !== events.at(-1)?.occurredAt)
    return result("Check the applied creation, video update and confirmation against Calvana’s event history.");
  for (const [index, event] of events.entries()) {
    const row = real[index];
    if (event.type !== sequence[index] || row.eventId !== event.id || row.revision !== event.revision ||
        row.type !== event.type || row.occurredAt !== event.occurredAt || event.slot !== slot ||
        event.at < Date.now() - retention || !event.review || event.review.issue)
      return result("Revision " + event.revision + " · " + (event.review?.issue ??
        "Check the event, applied receipt and linked time and host."));
    changes.push("Revision " + event.revision + " · " + event.description + " · applied receipt details match");
  }
  // These three transitions preserve the slot, status and attendance.
  // Labels come from the catalog, separately from the event fingerprint.
  const { catalog } = conn;
  const labels = {
    afterHost: catalog.members.find(m => m.id === b.host?.id)?.name,
    calendar: catalog.calendars.find(c => c.id === b.calendar?.id)?.name,
    form: catalog.forms.find(f => f.id === b.form?.id)?.name,
  };
  if (!labels.afterHost || !labels.calendar || (b.form && !labels.form) || copy.occurredAt !== b.bookedAt ||
      canonical(copy.proposal) !== canonical({ ...labels, after: b.startAt, status: b.status,
        attendance: b.attendance, requiresOwner: false }))
    return result("Check the saved proposal against the current host, calendar, form, time and status.");
  if (!sameSlot(meeting, b) || meeting.calvanaConfirmed !== b.confirmation?.confirmed ||
      meeting.calvanaFree !== b.free || meeting.calvanaEvidence?.attendance !== b.attendance ||
      meeting.calvanaEvidence?.outcome !== b.outcome?.status)
    return result("Check the linked call against the current invitation and confirmation.");
  changes.push("The proposal details match the current catalog and the linked call’s time and host.");
  if (!original || matches.length !== 1 || (binding !== "earlier" && binding !== "current" && binding !== "roster"))
    return result("The linked call has an unresolved import proposal. The copy stays on hold.");
  return result("The booking event already linked this call. The earlier import proposal stays on hold. No changes were made.",
    { revision: matches[0].revision, through: obj.applied });
}
