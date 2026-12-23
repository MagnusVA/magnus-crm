import type { WithoutSystemFields } from "convex/server";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { open, seal } from "./api";
import { parseCalvanaEvent } from "./events";
import { transferEvidence, transferOutstanding } from "./transferProtection";
import { outsideInitialWindow } from "./routeHistory";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type Tracking = Doc<"calvanaObjects">;
type Fields = Record<string, unknown>;
type Delivery = Pick<WithoutSystemFields<Receipt>, "tenantId" | "workspaceId" | "eventId" | "subjectId" |
  "type" | "revision" | "occurredAt" | "fromLog"> & { body: string };

export const checkCancellation = "Check this cancellation and the original booking together in Check booking.";
export const checkChange = "This invitation changed. Check the booking and its history before taking any action.";
export const predatesImport = "This change predates a reviewed import. Reconcile the history before applying it.";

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

// A pre-import update on an imported original must be compared with the
// actual copy. Neither Skip nor an older queued adoption can establish that.
export async function linkedHold(ctx: QueryCtx, obj: Tracking) {
  if (!obj.meetingId || obj.baselineAt === undefined || obj.linkedReview || obj.reviewedThrough !== undefined)
    return false;
  const row = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", (q) =>
      q.eq("tenantId", obj.tenantId).eq("subjectId", obj.subjectId).eq("state", "held").gte("revision", 0)).first();
  return row?.workspaceId === obj.workspaceId && row.type === "booking.updated" &&
    row.reason === predatesImport && row.occurredAt <= obj.baselineAt;
}

// Quarantine can stop a queued worker before it reaches adoption. Return
// its proposal to review in the transaction that blocks the worker.
export async function holdQueuedCopy(ctx: MutationCtx, obj: Tracking) {
  if (!obj.driftReceiptId) return;
  const copy = await ctx.db.get("calvanaReceipts", obj.driftReceiptId);
  if (copy?.baseline && copy.proposal?.requiresOwner && copy.state === "pending" &&
      copy.tenantId === obj.tenantId && copy.workspaceId === obj.workspaceId && copy.subjectId === obj.subjectId)
    await ctx.db.patch("calvanaReceipts", copy._id, {
      state: "held", reason: checkChange,
      ...(transferEvidence(copy) ? {} : { reviewedBy: undefined, reviewedAt: undefined }),
    });
}

// Existing receipts predate these guards. An unresolved cancellation or
// conflicting delivery must still prevent an old tab or a queued retry from
// discarding evidence or creating a call.
export async function reviewGuard(ctx: QueryCtx, conn: Connection | null, obj: Tracking | null) {
  if (!obj || !obj.subjectId.startsWith("bkg_")) return;
  if (obj.canceledBeforeImport || obj.linkedConflict || await linkedHold(ctx, obj) ||
      await transferOutstanding(ctx, obj)) return checkChange;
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
  obj: Tracking | null, newTransfer = false,
) {
  if (!obj || obj.workspaceId !== conn.workspaceId) return false;
  const { eventId: providerId, revision, tenantId, workspaceId, occurredAt, fromLog } = entry;
  const { subjectId } = obj;
  // A form's protected prefix can be replayed after the booking review.
  // Never let it block a later deletion or reintroduce erased answers.
  const form = subjectId.startsWith("sub_") && !!(obj.setterReview || obj.contactReviewReceiptId);
  if (form && (obj.deleted || (duplicate ? !duplicate.protectedDelivery : revision > obj.applied))) return false;
  // After recovery the outstanding pointer is gone. A changed delivery ID,
  // or a different event at a verified revision, still needs the exact digest.
  // A confirmation may already have applied by the time a conflicting
  // move arrives. Compare all observed revisions after this assignment.
  const review = obj.linkedReview;
  const assignedAt = obj.transferThrough ??
    (review?.effect === "move" || review?.effect === "moveAttendance" ? review.through : undefined);
  const checkMove = !!obj.meetingId && assignedAt !== undefined && revision > assignedAt && revision <= obj.observed;
  const prior = checkMove || (obj.transferThrough !== undefined && revision <= obj.transferThrough)
    ? await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", subjectId).eq("revision", revision)).first() : null;
  const recovered = prior?.protectedDelivery?.kind === "transfer" || duplicate?.protectedDelivery?.kind === "transfer" ||
    (obj.transferThrough !== undefined && duplicate?.protectedDelivery?.kind === "alias");
  const moveCollision = checkMove && prior && (prior.type === "booking.rescheduled" || entry.type === "booking.rescheduled") &&
    ((prior.body && (prior.state === "pending" || prior.state === "held")) ||
      (prior.state === "applied" && prior.type !== entry.type));
  const transfer = newTransfer || recovered || moveCollision || await transferOutstanding(ctx, obj);
  const linked = form || transfer || !!obj.heldReview || !!obj.linkedReview || !!obj.linkedConflict || await linkedHold(ctx, obj);
  if (!linked && !obj.canceledBeforeImport && !await earlierCreation(ctx, conn, obj)) return false;
  // A reviewed prefix never covers a new revision. Leave the live path
  // alone unless this ID was reused or the booking is already quarantined.
  const laterRepeat = !transfer && (obj.linkedReview || obj.heldReview) && duplicate && !duplicate.protectedDelivery && !duplicate.body &&
    (duplicate.state === "applied" || duplicate.state === "ignored") &&
    duplicate.subjectId === subjectId && duplicate.revision === revision && duplicate.type === entry.type;
  if (linked && !obj.linkedConflict && (!duplicate || laterRepeat) &&
      revision > (transfer ? obj.observed : obj.heldReview?.through ?? obj.linkedReview?.through ?? obj.observed) &&
      entry.subjectId === subjectId && entry.type !== "booking.created") return false;
  const raw = JSON.parse(await open(conn, "event:" + providerId, entry.body));
  let digest: string;
  try {
    digest = await deliveryDigest(raw);
  } catch {
    // An unrecognizable replacement cannot prove an exact replay.
    digest = await sha256Hex(canonical(["invalid", raw]));
  }
  const same = duplicate ?? prior ?? await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", subjectId).eq("revision", revision)).first();
  const base = { tenantId, workspaceId, subjectId, occurredAt, receivedAt: Date.now(), fromLog };
  const exact = same && same.workspaceId === workspaceId && same.subjectId === subjectId &&
    await savedDigest(conn, same) === digest;
  // The verified predecessor may predate retention of delivery digests.
  // Keep the first replay only as a comparison for the authenticated log.
  if (transfer && !obj.linkedConflict && duplicate && !duplicate.body && !duplicate.protectedDelivery &&
      duplicate.workspaceId === workspaceId && duplicate.subjectId === entry.subjectId &&
      duplicate.type === entry.type && revision === duplicate.revision && occurredAt === duplicate.occurredAt &&
      duplicate.state === "applied" && (!duplicate.replayedDigest || duplicate.replayedDigest === digest)) {
    if (!duplicate.replayedDigest)
      await ctx.db.patch("calvanaReceipts", duplicate._id, { replayedDigest: digest });
    return true;
  }
  // An imported creation can have lost its body before these protections
  // existed. Keep the first replay fingerprint to verify against the log.
  if (linked && !obj.linkedReview && !obj.linkedConflict && duplicate && !duplicate.body &&
      !duplicate.protectedDelivery && duplicate.subjectId === entry.subjectId &&
      duplicate.type === "booking.created" && duplicate.type === entry.type &&
      duplicate.occurredAt === occurredAt && duplicate.revision === revision &&
      duplicate.state === "ignored" && (!duplicate.replayedDigest || duplicate.replayedDigest === digest)) {
    if (!duplicate.replayedDigest)
      await ctx.db.patch("calvanaReceipts", duplicate._id, { replayedDigest: digest });
    return true;
  }
  // A conflicting payload lives outside the worker's revision range. A new
  // delivery ID can repeat that payload as well as the canonical event.
  const conflictType = form ? "submission.conflict" : "booking.conflict";
  const quarantined = !exact
    ? await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_type_and_digest", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", subjectId).eq("type", conflictType)
        .eq("protectedDelivery.digest", digest)).first() : null;
  const equivalent = exact ? same : quarantined?.workspaceId === workspaceId &&
      quarantined.protectedDelivery?.revision === revision ? quarantined : null;
  if (equivalent) {
    // Keep the original channel, even if the second source used another
    // delivery ID. A collision or matching revision alone proves nothing.
    if (transfer && exact && (entry.type === "booking.host_changed" || entry.type === "booking.rescheduled")) {
      const owner = equivalent.protectedDelivery?.kind === "alias" && equivalent.coveredBy
        ? await ctx.db.get("calvanaReceipts", equivalent.coveredBy) : equivalent;
      if (owner && owner.tenantId === tenantId && owner.workspaceId === workspaceId &&
          owner.subjectId === subjectId && owner.type === entry.type && owner.revision === revision &&
          owner.body && (owner === same || await savedDigest(conn, owner) === digest)) {
        const corroborated = owner.fromLog !== undefined && owner.fromLog !== fromLog && !owner.transferCorroborated;
        // The first delivery may still have been on-calendar. Record an
        // observed removal before a reversal can make that evidence disappear.
        const protect = newTransfer && !owner.protectedDelivery && revision > obj.applied &&
          (owner.state === "pending" || owner.state === "held");
        if (corroborated || (protect && !owner.transferCheck)) {
          await ctx.db.patch("calvanaReceipts", owner._id, {
            ...(corroborated ? { transferCorroborated: true } : {}),
            ...(protect ? { transferCheck: true } : {}),
          });
        }
        if (protect && !obj.transferReceiptId)
          await ctx.db.patch("calvanaObjects", obj._id, { transferReceiptId: owner._id });
      }
      if (duplicate) return true;
    }
    if (duplicate) return !exact;
    await ctx.db.insert("calvanaReceipts", {
      ...base, eventId: providerId, revision, type: form ? "submission.replay" : "booking.replay", state: "ignored",
      coveredBy: form ? equivalent._id : equivalent.coveredBy ?? equivalent._id,
      protectedDelivery: { kind: "alias", providerId, revision, digest },
    });
    return true;
  }
  // Preserve ordinary ordering while the original is held. A verified
  // disposition, by contrast, never authorizes another delivery to apply.
  const unknown = entry.subjectId === providerId;
  if (!same && !unknown && !obj.canceledBeforeImport && !obj.linkedConflict &&
      (!linked || (revision > obj.applied && entry.type !== "booking.created"))) return false;
  const conflict = !!same || unknown || entry.type === "booking.created" || (linked && revision <= obj.applied) ||
    revision <= (obj.canceledBeforeImport?.revision ?? -1);
  const conflictKey = linked ? [subjectId, providerId, digest] : [providerId, digest];
  const eventId = duplicate ? "conflict:" + await sha256Hex(canonical(conflictKey)) : providerId;
  if (duplicate && await receiptById(ctx, entry, eventId)) return true;
  const held = await ctx.db.insert("calvanaReceipts", {
    ...base, eventId, body: form ? undefined : entry.body, state: "held", reason: checkChange,
    type: conflict ? conflictType : entry.type, revision: conflict ? -2 : revision,
    protectedDelivery: { kind: conflict ? "conflict" : "change", providerId, revision, digest },
  });
  if (newTransfer && !conflict && !obj.transferReceiptId)
    await ctx.db.patch("calvanaObjects", obj._id, { transferReceiptId: held });
  if (!form && linked && conflict && !obj.linkedConflict) {
    await holdQueuedCopy(ctx, obj);
    await ctx.db.patch("calvanaObjects", obj._id, { linkedConflict: held });
  }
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
