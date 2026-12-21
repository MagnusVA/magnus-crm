import type { WithoutSystemFields } from "convex/server";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { open, seal } from "./api";
import { parseCalvanaEvent } from "./events";
import { outsideInitialWindow } from "./routeHistory";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type Tracking = Doc<"calvanaObjects">;
type Fields = Record<string, unknown>;
type Delivery = Pick<WithoutSystemFields<Receipt>, "tenantId" | "workspaceId" | "eventId" | "subjectId" |
  "type" | "revision" | "occurredAt" | "fromLog"> & { body: string };

export const checkCancellation = "Check this cancellation and the original booking together in Check booking.";
export const checkChange = "This invitation changed. Check the booking and its history before taking any action.";

// Compare the original JSON, including the full answers, guest addresses and
// attribution. The booking parser deliberately retains only a subset of these.
export function canonical(value: unknown) {
  return JSON.stringify(value, (_, item) => isRecord(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}

// The provider replaces private portal links with null for a reader without
// links:read. Never send these capabilities to the browser or use them as proof.
export function bookingFields(raw: unknown): Fields {
  if (!isRecord(raw)) throw new Error("Invalid booking history");
  const { links, ...fields } = raw;
  if (links != null && (!isRecord(links) || Object.entries(links).some(([k, value]) =>
    !["manage_url", "confirm_url", "join_url", "guest_url"].includes(k) ||
    (value !== null && typeof value !== "string")))) throw new Error("Invalid booking links");
  return fields;
}

// Delivery IDs can differ on a replay. Retain the actor, revision, previous
// values, timestamp and full invitation, including fields the parser omits.
export function deliveryDigest(raw: unknown) {
  if (!isRecord(raw) || !isRecord(raw.data)) throw new Error("Invalid event");
  const { id: _id, ...event } = raw;
  const object = bookingFields(raw.data.object);
  return sha256Hex(canonical({ ...event, data: { ...raw.data, object } }));
}

// Group the last verified state so a later review can check continuity even
// after the original bodies and provider history have expired. No restore or
// move is inferred from matching only part of the canceled invitation.
export async function terminalDigests(fields: Fields) {
  const { start_at, end_at, calendar, host, reschedule_count, status, attendance, outcome, free,
    conferencing, updated_at: _updated, ...stable } = fields;
  const digest = (v: unknown) => sha256Hex(canonical(v));
  return {
    invitation: await digest(fields),
    stable: await digest(stable),
    slot: await digest({ start_at, end_at, calendar, host, reschedule_count }),
    status: await digest({ status, attendance, outcome, free, conferencing }),
  };
}

// Calvana reports the former status, attendance and outcome on a restore,
// plus the former time, host and confirmation when those changed. Rebuild
// the prior snapshot from that evidence and the two required cancellation
// invariants. The result describes this receipt only. It never releases it.
export async function matchesCancellation(
  conn: Connection, obj: Tracking, row: Receipt, current: unknown,
) {
  const audit = obj.canceledBeforeImport;
  const delivery = row.protectedDelivery;
  if (!audit || delivery?.kind !== "change" || !row.body || row.state !== "held" ||
      row.type !== "booking.restored" || row.revision !== audit.revision + 1 ||
      obj.observed !== row.revision || obj.reviewedThrough !== audit.revision ||
      row.subjectId !== obj.subjectId || row.tenantId !== conn.tenantId || row.workspaceId !== conn.workspaceId)
    return false;
  try {
    const raw = JSON.parse(await open(conn, "event:" + delivery.providerId, row.body));
    const event = parseCalvanaEvent(raw);
    if (event.kind !== "booking" || event.type !== row.type || event.test || event.subjectId !== obj.subjectId ||
        event.workspaceId !== conn.workspaceId || event.id !== delivery.providerId || event.revision !== row.revision ||
        event.timestamp < audit.canceledAt || await deliveryDigest(raw) !== delivery.digest) return false;
    const fields = bookingFields(raw.data.object);
    const previous = raw.data.previous;
    if (canonical(fields) !== canonical(bookingFields(current)) || fields.status !== "scheduled" ||
        !isRecord(previous) || previous.status !== "cancelled" || previous.attendance !== "cancelled" ||
        !isRecord(previous.outcome) || Object.keys(previous).some((key) =>
          !["status", "attendance", "outcome", "start_at", "end_at", "host", "confirmation"].includes(key))) return false;
    const prior = await terminalDigests({ ...fields, ...previous, free: true, conferencing: null });
    return prior.stable === audit.terminal.stable && prior.slot === audit.terminal.slot &&
      prior.status === audit.terminal.status;
  } catch {
    return false;
  }
}

function receiptOfType(ctx: QueryCtx, obj: Tracking, type: string) {
  return ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_type_and_digest", (q) =>
    q.eq("tenantId", obj.tenantId).eq("subjectId", obj.subjectId).eq("type", type)).first();
}

async function earlierCreation(ctx: QueryCtx, conn: Connection, obj: Tracking) {
  if (obj.applied !== -1 || obj.meetingId || obj.workspaceId !== conn.workspaceId ||
      !obj.subjectId.startsWith("bkg_")) return false;
  const first = await receiptOfType(ctx, obj, "booking.created");
  return !!first && first.workspaceId === conn.workspaceId && !first.meetingId &&
    !first.proposal?.requiresOwner && !first.waitingFor &&
    (first.state === "held" || first.state === "pending") && await outsideInitialWindow(ctx, conn, first.occurredAt);
}

// Existing receipts predate these guards. An unresolved cancellation or
// conflicting delivery must still prevent an old tab or a queued retry from
// discarding evidence or creating a call.
export async function reviewGuard(ctx: QueryCtx, conn: Connection | null, obj: Tracking | null) {
  if (!obj || !obj.subjectId.startsWith("bkg_")) return;
  if (obj.canceledBeforeImport) return checkChange;
  if (obj.applied !== -1 || obj.meetingId) return;
  if (await receiptOfType(ctx, obj, "booking.conflict")) return checkChange;
  if (conn && await receiptOfType(ctx, obj, "booking.cancelled") && await earlierCreation(ctx, conn, obj))
    return checkCancellation;
}

export async function reviewOnly(ctx: QueryCtx, conn: Connection, obj: Tracking | null) {
  return !!await reviewGuard(ctx, conn, obj);
}

function receiptById(ctx: QueryCtx, row: Delivery, eventId: string) {
  return ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_eventId", (q) =>
    q.eq("tenantId", row.tenantId).eq("eventId", eventId)).unique();
}

async function savedDigest(conn: Connection, row: Receipt) {
  if (row.protectedDelivery) return row.protectedDelivery.digest;
  if (!row.body) return;
  try {
    return await deliveryDigest(JSON.parse(await open(conn, "event:" + row.eventId, row.body)));
  } catch {
    return;
  }
}

// Resolve a reused ID against the *original* protected booking first. The
// payload may now name another booking, which must not receive this change.
export async function protectDelivery(
  ctx: MutationCtx, conn: Connection, entry: Delivery, duplicate: Receipt | null,
  obj: Tracking | null,
) {
  if (!obj || obj.workspaceId !== conn.workspaceId ||
      (!obj.canceledBeforeImport && !await earlierCreation(ctx, conn, obj))) return false;
  const { eventId: providerId, revision, tenantId, workspaceId, occurredAt, fromLog } = entry;
  const { subjectId } = obj;
  const raw = JSON.parse(await open(conn, "event:" + providerId, entry.body));
  let digest: string;
  try {
    digest = await deliveryDigest(raw);
  } catch {
    // An unrecognizable replacement cannot prove an exact replay.
    digest = await sha256Hex(canonical(["invalid", raw]));
  }
  const same = duplicate ?? await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", subjectId).eq("revision", revision)).first();
  const base = { tenantId, workspaceId, subjectId, occurredAt, receivedAt: Date.now(), fromLog };
  const exact = same && same.workspaceId === workspaceId && same.subjectId === subjectId &&
    await savedDigest(conn, same) === digest;
  // A conflicting payload lives outside the worker's revision range. A new
  // delivery ID can repeat that payload as well as the canonical event.
  const quarantined = !exact
    ? await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_type_and_digest", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", subjectId).eq("type", "booking.conflict")
        .eq("protectedDelivery.digest", digest)).first() : null;
  const equivalent = exact ? same : quarantined?.workspaceId === workspaceId &&
      quarantined.protectedDelivery?.revision === revision ? quarantined : null;
  if (equivalent) {
    // Preserve normal event-log corroboration of a pending signed delivery.
    if (duplicate) return !exact;
    await ctx.db.insert("calvanaReceipts", {
      ...base, eventId: providerId, revision, type: "booking.replay", state: "ignored",
      coveredBy: equivalent.coveredBy ?? equivalent._id,
      protectedDelivery: { kind: "alias", providerId, revision, digest },
    });
    return true;
  }
  // Preserve ordinary ordering while the original is held. A verified
  // disposition, by contrast, never authorizes another delivery to apply.
  const unknown = entry.subjectId === providerId;
  if (!same && !unknown && !obj.canceledBeforeImport) return false;
  const conflict = !!same || unknown || entry.type === "booking.created" ||
    revision <= (obj.canceledBeforeImport?.revision ?? -1);
  const eventId = duplicate ? "conflict:" + await sha256Hex(canonical([providerId, digest])) : providerId;
  if (duplicate && await receiptById(ctx, entry, eventId)) return true;
  await ctx.db.insert("calvanaReceipts", {
    ...base, eventId, body: entry.body, state: "held", reason: checkChange,
    type: conflict ? "booking.conflict" : entry.type, revision: conflict ? -2 : revision,
    protectedDelivery: { kind: conflict ? "conflict" : "change", providerId, revision, digest },
  });
  if (!conflict && revision > obj.observed) await ctx.db.patch("calvanaObjects", obj._id, { observed: revision });
  return true;
}

// A restore can appear in the schedule before its event. Retain that copy
// separately and never make it eligible for the generic snapshot importer.
export async function observeAfterCancellation(ctx: MutationCtx, conn: Connection, obj: Tracking, raw: string) {
  const audit = obj.canceledBeforeImport;
  if (!audit || obj.workspaceId !== conn.workspaceId) return;
  const digest = await sha256Hex(canonical(bookingFields(JSON.parse(raw))));
  if (digest === audit.terminal.invitation) return;
  const { subjectId, tenantId, workspaceId } = obj;
  const eventId = "canceled-snapshot:" + subjectId + ":" + digest;
  if (await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_eventId", (q) =>
    q.eq("tenantId", tenantId).eq("eventId", eventId)).first()) return;
  const receivedAt = Date.now();
  await ctx.db.insert("calvanaReceipts", {
    tenantId, workspaceId, subjectId, eventId, type: "booking.conflict", revision: -2,
    state: "held", reason: checkChange, receivedAt, occurredAt: receivedAt,
    protectedDelivery: { kind: "snapshot", providerId: subjectId, revision: -1, digest },
    body: await seal(conn, "event:" + eventId, raw),
  });
}
