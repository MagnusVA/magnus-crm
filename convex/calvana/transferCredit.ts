import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { attributionsForMeeting, bookingCloserOf } from "../lib/attribution/dealAttributions";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isRecord } from "../lib/payloadExtraction";

type Meeting = Doc<"meetings">;

// Older transfers wrote the previous closer on each leg. Only explain
// that marker when the booking credit, applied receipts and matching
// meeting events give a single ordered path to today's assignment.
export async function lastCalvanaTransfer(
  ctx: QueryCtx, m: Meeting, booked: Id<"users">, purpose: "display" | Doc<"calvanaReceipts">,
) {
  const { tenantId, calvanaBookingId: bookingId } = m;
  if (!bookingId || !m.reassignedFromCloserId || m.bookingProvider !== "calvana") return;
  const cursor = await ctx.db.query("calvanaObjects").withIndex("by_tenantId_and_subjectId", (q) =>
    q.eq("tenantId", tenantId).eq("subjectId", bookingId)).unique();
  if (!cursor?.meetingId) return;
  // Detail can show the history of a replaced slot. Correcting an old marker
  // requires a real provider change for the current slot, never a snapshot.
  if (purpose !== "display") {
    const row = purpose;
    if (cursor.meetingId !== m._id || row.baseline || !row.body || row.protectedDelivery ||
        row.tenantId !== tenantId || row.workspaceId !== cursor.workspaceId || row.subjectId !== bookingId ||
        row.revision <= cursor.applied ||
        (row.type !== "booking.host_changed" && row.type !== "booking.restored")) return;
  }
  // Read one meeting in occurrence order. Bound the full range before
  // filtering so a partial history can never authorize a marker repair.
  const budget = createLiveReadState();
  const events = await readLiveQueryRows(ctx.db.query("domainEvents")
    .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
      q.eq("tenantId", tenantId).eq("entityType", "meeting").eq("entityId", m._id)), 256, budget);
  if (events.capped) return;
  const legs = events.rows.filter((e) => e.eventType === "meeting.reassigned" || e.eventType === "meeting.restored");
  if (!legs.length || legs.length > 50) return;
  const changes: Doc<"calvanaReceipts">[] = [];
  for (const type of ["booking.host_changed", "booking.restored"] as const) {
    const applied = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_meetingId_and_state_and_type", (q) =>
        q.eq("tenantId", tenantId).eq("meetingId", m._id).eq("state", "applied")
          .eq("type", type)), 50 - changes.length, budget);
    if (applied.capped) return;
    changes.push(...applied.rows);
  }
  if (changes.length !== legs.length) return;
  changes.sort((a, b) => a.revision - b.revision);
  const participants = new Set([booked]);
  let current = booked;
  let last: { from: Id<"users">; at: number } | undefined;
  for (const [i, leg] of legs.entries()) {
    const receipt = changes[i];
    const restore = leg.eventType === "meeting.restored";
    if (leg.source !== "pipeline" || !leg.metadata || leg.toStatus !== "scheduled" ||
        leg.fromStatus !== (restore ? "canceled" : "scheduled") ||
        receipt.type !== (restore ? "booking.restored" : "booking.host_changed") ||
        receipt.subjectId !== bookingId || receipt.workspaceId !== cursor.workspaceId ||
        receipt.occurredAt !== leg.occurredAt || receipt.baseline || receipt.revision < 0 ||
        receipt.revision > cursor.applied || (i && (changes[i - 1].revision >= receipt.revision ||
          legs[i - 1].occurredAt >= leg.occurredAt))) return;
    let data: unknown;
    try { data = JSON.parse(leg.metadata); } catch { return; }
    if (!isRecord(data) || data.source !== "calvana" || data.opportunityId !== m.opportunityId ||
        data.fromCloserId !== current || typeof data.toCloserId !== "string") return;
    const next = ctx.db.normalizeId("users", data.toCloserId);
    if (!next) return;
    participants.add(next);
    if (next !== current) last = { from: current, at: leg.occurredAt };
    current = next;
  }
  if (!last || current !== m.assignedCloserId ||
      (m.reassignedFromCloserId !== booked && m.reassignedFromCloserId !== last.from)) return;
  for (const id of participants) {
    if ((await ctx.db.get("users", id))?.tenantId !== tenantId) return;
  }
  return last;
}

export async function calvanaReassignment(ctx: QueryCtx, meeting: Meeting) {
  if (!meeting.reassignedFromCloserId) return null;
  const rows = await attributionsForMeeting(ctx, meeting.tenantId, meeting._id);
  const credit = bookingCloserOf(meeting, rows);
  if (!credit || credit.userId === meeting.assignedCloserId) return null;
  const last = await lastCalvanaTransfer(ctx, meeting, credit.userId, "display");
  if (!last) return null;
  const user = await ctx.db.get("users", last.from);
  if (user?.tenantId !== meeting.tenantId) return null;
  return {
    reassignedFromCloserName: user.fullName ?? user.email ?? "Unknown",
    reassignedAt: last.at,
    reason: "Host changed in Calvana",
  };
}
