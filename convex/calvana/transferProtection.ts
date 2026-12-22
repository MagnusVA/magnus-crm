import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { cutoffAt, setupAt } from "./routeHistory";
import { effectiveHosts, explainsPoolChange, rosterWindow } from "./rosterHistory";
import { open } from "./api";
import { matchesCommand } from "./commands";
import { parseCalvanaEvent, type CalvanaBooking, type CalvanaEvent } from "./events";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type Tracking = Doc<"calvanaObjects">;

export const outsideHostPool = "Review this calendar's new host.";

export function outsidePool(conn: Connection, b: CalvanaBooking) {
  const calendar = conn.catalog.calendars.find((c) => c.id === b.calendar?.id);
  return !!b.host?.id && !calendar?.hosts.includes(b.host.id);
}

// This only preserves evidence. Applying a transfer requires the full signed
// chain, current local authority and a fresh comparison with Calvana.
export async function needsTransferCheck(
  ctx: QueryCtx, conn: Connection, row: Pick<Receipt, "type" | "eventId" | "body">, obj: Tracking,
) {
  if (row.type !== "booking.host_changed" || !row.body) return false;
  const event = parseCalvanaEvent(JSON.parse(await open(conn, "event:" + row.eventId, row.body)));
  return event.kind === "booking" && await transferStatus(ctx, conn, event, obj) === true;
}

async function transferStatus(
  ctx: QueryCtx, conn: Connection, event: Extract<CalvanaEvent, { kind: "booking" }>, obj: Tracking,
) {
  const calendar = event.booking.calendar?.id;
  // A pending inspection does not yet establish that a newly assigned
  // host is outside the pool. Leave that decision to the ordinary worker.
  const checking = calendar && conn.rosterPending?.calendarIds.includes(calendar);
  const outside = outsidePool(conn, event.booking);
  const protectedCopy = (checking || !outside) && await transferCopy(ctx, obj);
  if (!checking && !protectedCopy && !outside) return false;
  if (checking && event.actor?.apiKeyId) {
    // Allow an unresolved command to unblock this inspection. Once it
    // finishes, even an acknowledged staff echo needs the normal checks.
    const commands = await ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_providerBookingId", (q) =>
        q.eq("tenantId", conn.tenantId).eq("providerBookingId", event.booking.id))
      .order("desc").take(50);
    const match = commands.find((command) => matchesCommand(command, event));
    if (match)
      return match.state === "sending" || match.state === "uncertain" ? "command" as const : "wait" as const;
  }
  return checking && !protectedCopy ? "wait" as const : true;
}

export function transferEvidence(row: Receipt) {
  if (row.transferCheck !== undefined) return row.transferCheck;
  // Legacy snapshots contain labels, not host IDs. Two distinct hosts
  // can share a name. Preserve ambiguous same-slot proposals too. Only
  // the full snapshot hash can later link one to a verified transfer.
  const p = row.proposal;
  if (row.baseline) return !!p?.requiresOwner && !!p.fromId && p.status === "scheduled" &&
    p.before !== undefined && p.before === p.after;
  // Older Retry cleared the hold reason while the worker was queued.
  return row.type === "booking.host_changed" && !!row.body && !row.waitingFor && !row.protectedDelivery &&
    ((row.state === "held" && row.reason === outsideHostPool) || (row.state === "pending" && !!row.reviewedBy));
}

export async function transferCopy(ctx: QueryCtx, obj: Tracking) {
  if (!obj.driftReceiptId) return;
  const copy = await ctx.db.get("calvanaReceipts", obj.driftReceiptId);
  if (copy && copy.tenantId === obj.tenantId && copy.workspaceId === obj.workspaceId &&
      copy.subjectId === obj.subjectId && (copy.state === "held" || copy.state === "pending") &&
      transferEvidence(copy)) return copy;
}

// Check the whole interval on Retry. A host can leave and rejoin between
// approval and commit even if the receipt was on-calendar at intake.
export async function protectPending(
  ctx: QueryCtx, conn: Connection, row: Receipt, obj: Tracking | null, failed = false,
) {
  if (!obj?.meetingId || row.type !== "booking.host_changed" || !row.body || row.protectedDelivery) return false;
  if (row.transferCheck) return true;
  const event = parseCalvanaEvent(JSON.parse(await open(conn, "event:" + row.eventId, row.body)));
  if (event.kind !== "booking" || event.type !== row.type || event.test || event.workspaceId !== conn.workspaceId ||
      event.id !== row.eventId || event.revision !== row.revision || event.subjectId !== row.subjectId ||
      event.timestamp !== row.occurredAt || row.subjectId !== obj.subjectId) return true;
  const status = await transferStatus(ctx, conn, event, obj);
  // Resolving the command can unblock this very roster inspection. Let
  // correlation run before applySlot waits. A failed worker cannot do that.
  if (status === "command") return failed ? "wait" : false;
  if (status || !row.reviewedBy || row.waitingFor) return status;
  const calendar = event.booking.calendar?.id;
  const host = event.booking.host?.id;
  if (!calendar || !host || outsidePool(conn, event.booking)) return true;
  const at = row.receivedAt;
  const [setup, cutoff, window] = await Promise.all([
    setupAt(ctx, conn, at), cutoffAt(ctx, conn, Date.now()),
    rosterWindow(ctx, conn, calendar, at, row.transferCheck === false ? "transferRetry" : "assignment"),
  ]);
  if (!setup || setup.changedAt >= at || setup.routes?.workspaceId !== conn.workspaceId ||
      setup.routes.generation > conn.generation || (cutoff && cutoff.version >= setup.version) || !window) return true;
  const original = effectiveHosts(setup, calendar, window.before);
  const current = conn.catalog.calendars.find((c) => c.id === calendar)?.hosts;
  if (!original?.includes(host) || !current?.includes(host)) return true;
  // An earlier removal still matters after the host joins again.
  return !!window.after && !await explainsPoolChange(ctx, conn, window.after, original, current, host);
}

export async function transferOutstanding(ctx: QueryCtx, obj: Tracking) {
  if (!obj.meetingId) return false;
  if (obj.transferReceiptId || await transferCopy(ctx, obj)) return true;
  if (obj.observed <= obj.applied) return false;
  // A different kind of hold can be earlier than a legacy transfer.
  // A bounded read that cannot rule one out must not authorize a repair.
  const budget = createLiveReadState();
  for (const state of ["held", "pending"] as const) {
    const found = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_subjectId_and_state_and_type_and_revision", (q) =>
        q.eq("tenantId", obj.tenantId).eq("subjectId", obj.subjectId).eq("state", state)
          .eq("type", "booking.host_changed").gt("revision", obj.applied)), 16, budget);
    if (found.capped || found.rows.some((r) => r.workspaceId === obj.workspaceId && transferEvidence(r))) return true;
  }
  return false;
}
