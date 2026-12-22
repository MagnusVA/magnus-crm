import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import {
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { getCalvana, requireBookingAdmin } from "../lib/bookingProvider";
import { sha256Hex } from "../lib/secretBox";
import { open, request, seal } from "./api";
import { contactHold, contactReview } from "./contactAnswers";
import { WEBHOOK_PREFIX } from "./connections";
import { objectState, prospectHistory } from "./objects";
import { parseCalvanaBooking, parseCalvanaEvent, receiptOccurredAt, type CalvanaEvent } from "./events";
import { verifyCalvanaSignature } from "./signature";
import { z } from "zod";
import { normalizeEmail, normalizePhone, isPlaceholderEmail } from "../lib/normalization";
import {
  checkLinkedCall, hasRelatedWork, historyAge, linkedImport, optionalImport, outstandingCreate, reviewPerson,
} from "./inboxQueue";
import { correlate } from "./commands";
import { needsTransferCheck, outsideHostPool, protectPending, transferEvidence } from "./transferProtection";
import {
  checkCancellation, checkChange, holdQueuedCopy, linkedHold, predatesImport, protectDelivery, reviewGuard,
} from "./cancellation";
import { blockedReason } from "../pipeline/blocked";
import { inspectBookingIdentity } from "../leads/identityResolution";
import { bookingInputs, CHANGED_ROUTE, LATE_BOOKING, latestProspectMeeting, OUTSIDE_BOOKING_WINDOW } from "./bookings";
import { outsideInitialWindow } from "./routeHistory";
import { uncertainRoster, waitingForRoster } from "./rosterHistory";
import { requestRosterCheck } from "./rosterAdoption";
import {
  earlierBookingWaiting,
  releaseNextHeldBooking,
  WAITING_FOR_EARLIER_BOOKING,
} from "../pipeline/holdOrder";

type Scope = Pick<Doc<"calvanaConnections">, "tenantId" | "workspaceId" | "generation">;
export const changedAfterImport = "The current invitation differs from this change after a reviewed import.";
const receiptArg = { id: v.id("calvanaReceipts") };
const workerConnection = v.object({ connectionId: v.id("calvanaConnections"), generation: v.number() });
type Receipt = Doc<"calvanaReceipts">;
type Connection = Doc<"calvanaConnections">;
const maxSize = 320 * 1024;

export async function ingest(ctx: ActionCtx, scope: Scope, raw: string, fromLog: boolean, sourceSubmission?: Id<"calvanaReceipts">): Promise<void> {
  const event = parseCalvanaEvent(JSON.parse(raw));
  if (event.test || event.workspaceId !== scope.workspaceId) throw new Error("Unexpected Calvana event");
  const { tenantId, workspaceId, generation } = scope;
  const created = event.kind === "booking" && event.type === "booking.created" ? event.booking : undefined;
  const identity = created?.prospect;
  const email = identity?.email && normalizeEmail(identity.email);
  const strong =
    email && !isPlaceholderEmail(email) ? email : identity?.phone && normalizePhone(identity.phone);
  const identityKey = strong ? await sha256Hex(tenantId + ":" + strong) : undefined;
  await ctx.runMutation(internal.calvana.inbox.receive, {
    tenantId,
    workspaceId,
    generation,
    fromLog,
    sourceSubmission,
    identityKey,
    eventId: event.id,
    type: event.type,
    subjectId: event.subjectId ?? event.id,
    revision: event.revision,
    occurredAt: receiptOccurredAt(event),
    body: await seal(scope, "event:" + event.id, raw),
  });
}

export const handle = httpAction(async (ctx, req) => {
  const key = new URL(req.url).pathname.slice(WEBHOOK_PREFIX.length);
  const reject = (status: number) => new Response(null, { status });
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(key)) return reject(404);
  if (Number(req.headers.get("content-length")) > maxSize) return reject(413);
  const routeHash = await sha256Hex(key);
  const scope = await ctx.runQuery(internal.calvana.connections.route, { routeHash });
  if (!scope) return reject(404);
  if (!scope.secret) return reject(503);
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > maxSize) return reject(413);
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return reject(400);
  }
  const secret = await open(scope, "secret", scope.secret);
  if (!(await verifyCalvanaSignature(raw, req.headers, [secret]))) return reject(401);
  let event: CalvanaEvent;
  try {
    event = parseCalvanaEvent(JSON.parse(raw));
  } catch {
    return reject(400);
  }
  if (event.workspaceId !== scope.workspaceId || event.id !== req.headers.get("webhook-id"))
    return reject(403);
  if (event.test) {
    if (scope.setupId && event.type === "booking.created") {
      await ctx.runMutation(internal.calvana.connections.verify, {
        id: scope.setupId,
        routeHash,
        workspaceId: scope.workspaceId,
      });
    }
    return reject(204);
  }
  if (!scope.live) return reject(503);
  // Never acknowledge a delivery until both the receipt and job are durable.
  await ingest(ctx, scope, raw, false);
  return reject(204);
});

export { objectState } from "./objects";

/** A retained create can be inspected only inside its original workspace. */
export async function retainedCreation(conn: Connection, row: Receipt) {
  if (row.tenantId !== conn.tenantId || row.workspaceId !== conn.workspaceId || !row.body ||
      row.baseline || row.type !== "booking.created") return;
  try {
    const raw = await open(conn, "event:" + row.eventId, row.body);
    const event = parseCalvanaEvent(JSON.parse(raw));
    if (event.kind === "booking" && !event.test && event.type === row.type && event.id === row.eventId &&
        event.workspaceId === row.workspaceId && event.subjectId === row.subjectId && event.revision === row.revision)
      return { raw, booking: event.booking };
  } catch {
    // Missing or unreadable evidence must never be interpreted as a new person.
  }
}

// Generic historical approval only covers the displayed route. A later
// live booking can also create a person while a roster hold is waiting.
async function existingPerson(
  ctx: QueryCtx, conn: Connection, b: ReturnType<typeof parseCalvanaBooking>, rosterHold = false,
) {
  if (!rosterHold && (!b.bookedAt || !await outsideInitialWindow(ctx, conn, b.bookedAt))) return false;
  if (rosterHold && (!b.prospect || await latestProspectMeeting(ctx, conn.tenantId, b.prospect.id))) return true;
  try {
    const route = conn.mappings?.forms.find((f) => f.formId === b.form?.id);
    const { identity } = await bookingInputs(ctx, conn, b, route);
    const result = await inspectBookingIdentity(ctx, identity);
    return !!(result.match || result.conflicts?.length || result.withholdPhone || result.potentialDuplicateLeadId);
  } catch (error) {
    if (blockedReason(error) || (error instanceof ConvexError && String(error.data).startsWith("Hold: ")))
      return true;
    throw error;
  }
}

export async function originalNeedsReview(
  ctx: QueryCtx, conn: Connection, row: Receipt,
  { completed, dismiss }: { completed?: ReturnType<typeof parseCalvanaBooking>; dismiss?: boolean } = {},
) {
  if (row.waitingFor || row.proposal?.requiresOwner || row.meetingId) return false;
  if (row.baseline) {
    // A copy cannot be used to sidestep the original (including a queued
    // retry from another tab). Bulk dismissal already checks hasRelatedWork.
    const obj = await objectState(ctx, row.tenantId, row.subjectId);
    if (!obj || obj.meetingId || obj.applied !== -1) return false;
    for (const state of ["held", "pending"] as const) {
      const firstEvent = await first(ctx, row, state);
      if (firstEvent?.type === "booking.created") return true;
    }
    return false;
  }
  if (row.type !== "booking.created" || !row.proposal) return false;
  if (row.reason === reviewPerson) return true;
  const original = await retainedCreation(conn, row);
  const rosterHold = row.reason === uncertainRoster;
  if (!original || await existingPerson(ctx, conn, original.booking, rosterHold)) return true;
  // completeAnswers can replace an intact handle when a different answer
  // was shortened. Both the original and the data about to be written matter.
  const b = original.booking;
  if (!b.truncated) return false;
  // Skip has no fresh submission and permanently discards the retained body.
  if (dismiss && b.bookedAt && b.submissionId &&
      conn.mappings?.forms.some((f) => f.formId === b.form?.id && f.handleQuestion))
    return rosterHold || outsideInitialWindow(ctx, conn, b.bookedAt);
  return !!completed && await existingPerson(ctx, conn, completed, rosterHold);
}

async function schedule(ctx: MutationCtx, id: Id<"calvanaReceipts">, delay = 0) {
  await ctx.scheduler.runAfter(delay, internal.calvana.inbox.process, { id });
}

export const receive = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    workspaceId: v.string(),
    generation: v.number(),
    eventId: v.string(),
    subjectId: v.string(),
    type: v.string(),
    revision: v.number(),
    occurredAt: v.number(),
    body: v.string(),
    identityKey: v.optional(v.string()),
    fromLog: v.boolean(),
    sourceSubmission: v.optional(v.id("calvanaReceipts")),
  },
  handler: async (ctx, { generation, sourceSubmission, ...entry }) => {
    const { tenantId, workspaceId, subjectId, eventId, revision } = entry;
    const conn = await getCalvana(ctx, tenantId);
    if (!conn || conn.generation !== generation || conn.workspaceId !== workspaceId) {
      throw new Error("Calvana connection changed");
    }
    if (sourceSubmission && !await currentSubmission(ctx, conn, sourceSubmission, subjectId)) return;
    const duplicate = await ctx.db
      .query("calvanaReceipts")
      .withIndex("by_tenantId_and_eventId", (q) => q.eq("tenantId", tenantId).eq("eventId", eventId))
      .unique();
    // A new event type normally has no subject. Only a well-formed booking
    // object can associate it with an already protected invitation.
    let bookingId = subjectId;
    if (entry.type.startsWith("booking.") && subjectId === eventId) {
      const raw = JSON.parse(await open(conn, "event:" + eventId, entry.body));
      const b = raw?.data?.object;
      if (b?.object === "booking" && typeof b.id === "string" && /^bkg_[A-Za-z0-9_-]{1,128}$/.test(b.id))
        bookingId = b.id;
    }
    const current = await objectState(ctx, tenantId, duplicate?.subjectId ?? bookingId);
    const checkTransfer = entry.type === "booking.host_changed" && !!current?.meetingId &&
      current.subjectId === bookingId && await needsTransferCheck(ctx, conn, entry, current);
    const protectedOriginal = await protectDelivery(ctx, conn, entry, duplicate, current, checkTransfer);
    if (duplicate && duplicate.subjectId !== bookingId && bookingId.startsWith("bkg_")) {
      const incoming = await objectState(ctx, tenantId, bookingId);
      if (incoming?.meetingId && await protectDelivery(ctx, conn, entry, duplicate, incoming,
        !protectedOriginal && await needsTransferCheck(ctx, conn, entry, incoming))) return;
    }
    if (protectedOriginal) return;
    if (duplicate) {
      if (entry.fromLog && !duplicate.fromLog && duplicate.state === "pending") {
        await ctx.db.patch("calvanaReceipts", duplicate._id, { fromLog: true });
      }
      return;
    }
    const obj = bookingId === subjectId ? current : await objectState(ctx, tenantId, subjectId);
    const deleted = obj?.workspaceId === workspaceId && obj.deleted && subjectId.startsWith("sub_");
    const old = !!obj && (revision <= obj.applied || !!deleted);
    if (!obj) {
      await ctx.db.insert("calvanaObjects", {
        tenantId,
        workspaceId,
        subjectId,
        observed: revision,
        applied: -1,
      });
    } else if (!deleted && revision > obj.observed) {
      await ctx.db.patch("calvanaObjects", obj._id, { observed: revision });
    }
    const id = await ctx.db.insert("calvanaReceipts", {
      ...entry,
      receivedAt: Date.now(),
      state: old ? "ignored" : "pending",
      body: old ? undefined : entry.body,
      ...(entry.type === "booking.host_changed" && obj?.meetingId ? { transferCheck: checkTransfer } : {}),
    });
    if (checkTransfer && obj && !old && !obj.transferReceiptId)
      await ctx.db.patch("calvanaObjects", obj._id, { transferReceiptId: id });
    if (!old) await schedule(ctx, id);
  },
});

export const pending = internalQuery({
  args: {
    ...receiptArg,
    afterDiscovery: v.optional(workerConnection),
  },
  handler: async (ctx, { id, afterDiscovery }) => {
    const row = await ctx.db.get("calvanaReceipts", id);
    if (!row || row.protectedDelivery || (!row.body && !row.baseline) || row.state !== "pending") return null;
    const tenant = await ctx.db.get("tenants", row.tenantId);
    const conn = await getCalvana(ctx, row.tenantId);
    if (tenant?.status !== "active" || !conn || conn.workspaceId !== row.workspaceId) return null;
    if (afterDiscovery && (conn._id !== afterDiscovery.connectionId ||
        conn.generation !== afterDiscovery.generation)) return null;
    const object = row.type.startsWith("booking.") || row.subjectId.startsWith("sub_")
      ? await objectState(ctx, row.tenantId, row.subjectId) : null;
    if (row.subjectId.startsWith("sub_") && (object?.deleted || object?.workspaceId !== row.workspaceId)) return null;
    if (afterDiscovery && row.type === "submission.booked" &&
        !await canDiscoverBooking(ctx, row, object)) return null;
    const baselineAt = object?.baselineAt;
    const linked = linkedImport(row, object);
    if (object?.linkedConflict && !linked) return null;
    // A signed change can reveal previously missing revisions. Do that
    // discovery first, then avoid rereading the invitation while commit
    // would wait behind an earlier event. Commit still checks the order.
    if (!row.baseline && object && baselineAt !== undefined && row.occurredAt > baselineAt &&
        (row.fromLog || afterDiscovery) && row.type !== "booking.created" &&
        !row.reviewedBy && !object.canceledBeforeImport && row.revision > object.applied &&
        ((await first(ctx, row, "pending"))?._id !== id || await earlierHold(ctx, row))) return null;
    const protectTransfer = await protectPending(ctx, conn, row, object);
    if (protectTransfer === "wait") return null;
    return { row, conn, baselineAt, protectTransfer, linked };
  },
});

// A worker can receive revision 8 before 3. Re-read the provider log in
// publication order. Numbers may skip, so never wait for a literal revision 7.
async function predecessors(
  ctx: ActionCtx, conn: Connection, row: Receipt,
  discovery?: { sourceSubmission: Id<"calvanaReceipts">; beforeRead: () => Promise<boolean> },
) {
  let cursor: string | undefined;
  let sawCreate = false;
  for (let page = 0; page < 10; page++) {
    const result = (await request(ctx, conn, "/events", {
      query: { object_id: row.subjectId, limit: 100, cursor },
      beforeRead: discovery?.beforeRead,
    })) as { data: unknown[]; has_more: boolean; next_cursor?: string } | undefined;
    if (result === undefined) return;
    for (const value of result.data) {
      const event = parseCalvanaEvent(value);
      if (event.id === row.eventId || event.revision >= row.revision) return sawCreate;
      if (event.subjectId !== row.subjectId) throw new Error("Unexpected event object");
      await ingest(ctx, conn, JSON.stringify(value), true, discovery?.sourceSubmission);
      if (event.type === "booking.created") sawCreate = true;
    }
    if (!result.has_more) return sawCreate;
    if (!result.next_cursor || result.next_cursor === cursor) break;
    cursor = result.next_cursor;
  }
  throw new Error("Incomplete event history");
}

// A booked form can be the first delivery for this subject. Its saved
// links alone cannot identify the prospect we are about to look up.
async function canDiscoverBooking(
  ctx: QueryCtx, source: Receipt, object: Doc<"calvanaObjects"> | null, bookingId?: string,
) {
  if (!source.body || !object || object.workspaceId !== source.workspaceId || object.deleted) return false;
  const event = parseCalvanaEvent(JSON.parse(await open(source, "event:" + source.eventId, source.body)));
  if (event.kind !== "submission" || event.test || event.type !== source.type || event.id !== source.eventId ||
      event.subjectId !== source.subjectId || event.revision !== source.revision ||
      event.workspaceId !== source.workspaceId || event.timestamp !== source.occurredAt ||
      !event.submission.bookingId || (bookingId && bookingId !== event.submission.bookingId)) return false;
  const history = await prospectHistory(ctx, source.tenantId, event.submission.prospectId,
    object, object.prospectId, object.bookingId, event.submission.bookingId);
  return !history.restricted;
}

// A provider read can finish after deletion or a contact review. Recheck
// inside each mutation that saves a discovered booking.
export async function currentSubmission(
  ctx: QueryCtx, scope: Scope, id: Id<"calvanaReceipts">, bookingId: string,
) {
  const source = await ctx.db.get("calvanaReceipts", id);
  if (!source || source.tenantId !== scope.tenantId || source.workspaceId !== scope.workspaceId ||
      source.state !== "pending" || source.type !== "submission.booked") return false;
  const object = await objectState(ctx, scope.tenantId, source.subjectId);
  return canDiscoverBooking(ctx, source, object, bookingId);
}

export const missingBooking = internalQuery({
  args: { tenantId: v.id("tenants"), bookingId: v.string() },
  handler: async (ctx, { tenantId, bookingId }) => {
    const obj = await objectState(ctx, tenantId, bookingId);
    if (obj?.meetingId || obj?.canceledBeforeImport) return false;
    const first = await ctx.db
      .query("calvanaReceipts")
      .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
        q.eq("tenantId", tenantId).eq("subjectId", bookingId).gte("revision", 0),
      )
      .first();
    return first?.type !== "booking.created";
  },
});

// A submission can arrive before its booking or survive a lost delivery.
// Only real booking events, or an approved current snapshot, can write calls.
async function findBooking(ctx: ActionCtx, conn: Doc<"calvanaConnections">, row: Receipt, raw: string) {
  const event = parseCalvanaEvent(JSON.parse(raw));
  if (
    event.kind !== "submission" ||
    !event.submission.bookingId ||
    !conn.mappings?.forms.some((f) => f.formId === event.submission.form?.id)
  )
    return;
  const { tenantId, generation } = conn;
  const bookingId = event.submission.bookingId;
  if (!(await ctx.runQuery(internal.calvana.inbox.missingBooking, { tenantId, bookingId }))) return;
  const beforeRead = async () => !!await ctx.runQuery(internal.calvana.inbox.pending, {
    id: row._id, afterDiscovery: { connectionId: conn._id, generation },
  });
  const discovered = await predecessors(ctx, conn, {
    ...row, subjectId: bookingId, revision: Number.MAX_SAFE_INTEGER,
  }, { sourceSubmission: row._id, beforeRead });
  if (discovered !== false) return;
  const at = Date.now();
  const value = await request(ctx, conn, "/bookings/" + bookingId, { beforeRead });
  if (value === undefined) return;
  const booking = parseCalvanaBooking(value);
  if (
    booking.id !== bookingId ||
    booking.submissionId !== event.subjectId ||
    booking.prospect?.id !== event.submission.prospectId ||
    booking.form?.id !== event.submission.form?.id
  ) {
    throw new Error("Submission does not match the current booking");
  }
  await ctx.runMutation(internal.calvana.sync.observe, {
    tenantId,
    generation,
    raw: JSON.stringify(value),
    sourceSubmission: row._id,
    at,
  });
}

// Fetch only the missing answers. A later snapshot may have a new host or
// time and has no event revision, so it must never replace the signed slot.
const answerLabel = z.looseObject({ question_id: z.string(), question_text: z.string().nullish() });
const fullAnswers = z.object({
  object: z.literal("submission"),
  id: z.string(),
  booking_id: z.string(),
  prospect: z.object({ id: z.string() }),
  form: z.object({ id: z.string() }),
  answers: z.array(answerLabel),
});
export async function completeAnswers(
  ctx: ActionCtx, conn: Doc<"calvanaConnections">, raw: string, forComparison = false,
) {
  const envelope = JSON.parse(raw);
  const event = parseCalvanaEvent(envelope);
  if (event.kind !== "booking" || !event.booking.submissionId || (!event.booking.truncated && !forComparison)) return raw;
  const b = event.booking;
  const sub = fullAnswers.parse(await request(ctx, conn, "/submissions/" + b.submissionId, { history: forComparison }));
  if (
    sub.id !== b.submissionId ||
    sub.prospect.id !== b.prospect?.id ||
    sub.booking_id !== b.id ||
    sub.form.id !== b.form?.id
  )
    throw new Error("Mismatched submission");
  const answers = envelope.data.object.answers;
  const captured = z.array(answerLabel).parse(forComparison && answers === undefined ? [] : answers);
  const labels = new Map(captured.map((a) => [a.question_id, a.question_text]));
  envelope.data.object.answers = sub.answers.map((answer) => ({
    ...answer,
    question_text: labels.get(answer.question_id) ?? answer.question_text,
  }));
  return JSON.stringify(envelope);
}

// Cancel only the stale import approval. A real booking may have arrived
// before the worker starts, during the GET, or before a transport retry.
export async function holdLinkedImport(ctx: MutationCtx, row: Receipt, obj: Doc<"calvanaObjects"> | null) {
  if (row.state !== "pending" || !linkedImport(row, obj)) return false;
  await ctx.db.patch("calvanaReceipts", row._id, {
    state: "held", reason: checkLinkedCall, reviewedBy: undefined, reviewedAt: undefined,
  });
  return true;
}

export const prepareImportRead = internalMutation({
  args: {
    ...receiptArg, connection: workerConnection,
    reviewedBy: v.optional(v.id("users")), reviewedAt: v.optional(v.number()),
  },
  handler: async (ctx, { id, connection, reviewedBy, reviewedAt }) => {
    const row = await ctx.db.get("calvanaReceipts", id);
    if (!row?.baseline || row.state !== "pending" || row.reviewedBy !== reviewedBy ||
        row.reviewedAt !== reviewedAt || row.proposal?.requiresOwner || row.protectedDelivery) return false;
    const conn = await getCalvana(ctx, row.tenantId);
    if (!conn || conn._id !== connection.connectionId || conn.generation !== connection.generation ||
        conn.workspaceId !== row.workspaceId || (await ctx.db.get("tenants", row.tenantId))?.status !== "active")
      return false;
    const obj = await objectState(ctx, row.tenantId, row.subjectId);
    if (await holdLinkedImport(ctx, row, obj)) return false;
    return !obj?.linkedConflict;
  },
});

export const process = internalAction({
  args: receiptArg,
  handler: async (ctx, { id }): Promise<void> => {
    const work = await ctx.runQuery(internal.calvana.inbox.pending, { id });
    if (!work) return;
    const { row, conn } = work;
    const connection = { connectionId: conn._id, generation: conn.generation };
    try {
      if (row.baseline) {
        const beforeRead = () => ctx.runMutation(internal.calvana.inbox.prepareImportRead, {
          id, connection, reviewedBy: row.reviewedBy, reviewedAt: row.reviewedAt,
        });
        if (work.linked) {
          await beforeRead();
          return;
        }
        if (row.proposal?.requiresOwner) {
          // Discover any missing predecessors before attempting a correction.
          await predecessors(ctx, conn, { ...row, revision: Number.MAX_SAFE_INTEGER });
        }
        const fresh = await request(ctx, conn, "/bookings/" + row.subjectId, {
          beforeRead: row.proposal?.requiresOwner === false ? beforeRead : undefined,
        });
        if (fresh === undefined) return;
        await ctx.runMutation(internal.calvana.sync.adopt, {
          id,
          raw: JSON.stringify(fresh),
          generation: conn.generation,
        });
        return;
      }
      let raw = await open(conn, "event:" + row.eventId, work.row.body!);
      if (row.type === "booking.created") raw = await completeAnswers(ctx, conn, raw);
      if (row.type === "submission.booked") await findBooking(ctx, conn, row, raw);
      let baselineAt = work.baselineAt;
      if (work.protectTransfer) {
        // Defer provider reads to the bounded transfer check, even on webhook intake.
        await ctx.runMutation(internal.calvana.inbox.commit, { id, raw, generation: conn.generation });
        return;
      }
      if (!row.fromLog && row.type.startsWith("booking.") && row.type !== "booking.created") {
        await predecessors(ctx, conn, row);
        if (baselineAt !== undefined && row.occurredAt > baselineAt) {
          const current = await ctx.runQuery(internal.calvana.inbox.pending, { id, afterDiscovery: connection });
          if (!current) return;
          baselineAt = current.baselineAt;
        }
      }
      // An accepted snapshot has no event revision. Publication time alone
      // cannot establish which side of the repair a delayed event belongs to.
      let verifiedBaselineAt;
      if (baselineAt !== undefined && row.occurredAt > baselineAt) {
        const event = parseCalvanaEvent(JSON.parse(raw));
        if (event.kind === "booking") {
          const latest = parseCalvanaBooking(await request(ctx, conn, "/bookings/" + row.subjectId));
          const b = event.booking;
          if (
            latest.id === b.id &&
            latest.status === b.status &&
            latest.startAt === b.startAt &&
            latest.endAt === b.endAt &&
            latest.host?.id === b.host?.id &&
            latest.form?.id === b.form?.id &&
            latest.calendar?.id === b.calendar?.id &&
            latest.prospect?.id === b.prospect?.id
          ) {
            verifiedBaselineAt = baselineAt;
          }
        }
      }
      await ctx.runMutation(internal.calvana.inbox.commit, {
        id,
        raw,
        generation: conn.generation,
        verifiedBaselineAt,
      });
    } catch {
      // Failed actions are not retried by the scheduler. Keep encrypted evidence
      // and turn repeated failures into an operator-visible inbox entry.
      await ctx.runMutation(internal.calvana.inbox.failed, { id, connection });
    }
  },
});

// Recheck in the transaction that would release or hold the receipt. A
// roster observation can commit while the worker is reading Calvana.
async function preserveTransfer(
  ctx: MutationCtx, conn: Connection, row: Receipt, object: Doc<"calvanaObjects">, failed = false,
) {
  const protection = await protectPending(ctx, conn, row, object, failed);
  if (!protection) return false;
  if (protection === "wait") return true;
  if (!object.transferReceiptId)
    await ctx.db.patch("calvanaObjects", object._id, { transferReceiptId: row._id });
  await ctx.db.patch("calvanaReceipts", row._id, {
    state: "held", reason: outsideHostPool, transferCheck: true,
  });
  return true;
}

export const failed = internalMutation({
  args: { ...receiptArg, connection: v.optional(workerConnection) },
  handler: async (ctx, { id, connection }) => {
    const row = await ctx.db.get("calvanaReceipts", id);
    if (row?.state !== "pending") return;
    const object = row.subjectId.startsWith("bkg_") || row.subjectId.startsWith("sub_")
      ? await objectState(ctx, row.tenantId, row.subjectId) : null;
    if (row.subjectId.startsWith("sub_") && (object?.deleted || object?.workspaceId !== row.workspaceId)) return;
    const linked = linkedImport(row, object);
    if (object?.linkedConflict && !linked) return;
    // A reconnect can invalidate a predecessor read mid-page. A stale
    // worker must not spend the replacement connection's retry allowance.
    const attempts = (row.attempts ?? 0) + 1;
    const held = attempts >= 4;
    const transfer = held && !row.baseline && row.type === "booking.host_changed" && object?.meetingId;
    if (connection || transfer || linked) {
      const conn = await getCalvana(ctx, row.tenantId);
      if (connection && (conn?._id !== connection.connectionId || conn.generation !== connection.generation)) return;
      if (linked) {
        if (conn?.workspaceId === row.workspaceId) await holdLinkedImport(ctx, row, object);
        return;
      }
      if (transfer && object &&
          (!conn || conn.workspaceId !== row.workspaceId || await preserveTransfer(ctx, conn, row, object, true))) return;
    }
    await ctx.db.patch("calvanaReceipts", id, {
      attempts,
      ...(held
        ? {
            state: "held" as const,
            reason: "Processing failed. Check the connection and retry.",
          }
        : {}),
    });
    if (!held) await schedule(ctx, id, attempts * 30_000);
  },
});

async function first(ctx: QueryCtx, row: Receipt, state: "held" | "pending") {
  return ctx.db
    .query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", (q) =>
      q.eq("tenantId", row.tenantId).eq("subjectId", row.subjectId).eq("state", state).gte("revision", 0),
    )
    .first();
}

async function earlierHold(ctx: QueryCtx, row: Receipt) {
  const held = await first(ctx, row, "held");
  return !!held && held.revision < row.revision;
}

// A caller must first apply this exact event. Only then advance its revision
// and discard the retained body. Reviewed chains share this bookkeeping with
// live ingestion but resume the queue only after their last event.
export async function recordApplied(
  ctx: MutationCtx, object: Doc<"calvanaObjects">, row: Receipt,
  applied: { meetingId?: Id<"meetings">; leadId?: Id<"leads">; ignored?: boolean; deleted?: boolean },
) {
  await ctx.db.patch("calvanaObjects", object._id, {
    applied: row.revision,
    lastType: row.type,
    lastEventAt: row.occurredAt,
    meetingId: applied.meetingId ?? object.meetingId,
    leadId: applied.deleted ? undefined : (applied.leadId ?? object.leadId),
    deleted: applied.deleted ?? object.deleted,
  });
  await ctx.db.patch("calvanaReceipts", row._id, {
    state: applied.ignored ? "ignored" : "applied",
    body: undefined,
    meetingId: applied.meetingId,
  });
}

export async function resumeQueue(ctx: MutationCtx, row: Receipt) {
  if (row.identityKey) await releaseNextHeldBooking(ctx, row, row.identityKey);
  const next = await first(ctx, row, "pending");
  if (next) await schedule(ctx, next._id);
}

// A form deletion is terminal. Clear only this submission's queued bodies,
// preserving receipt identities and any operator audit. The answer cleanup
// already paginates during commit, so larger queues continue in their own job.
async function retireFormUpdates(ctx: MutationCtx, object: Doc<"calvanaObjects">, cursor?: string | null) {
  const query = ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", q =>
      q.eq("tenantId", object.tenantId).eq("subjectId", object.subjectId));
  const limit = 6;
  const result = cursor === undefined ? null : await query.paginate({ cursor, numItems: limit });
  const rows = result?.page ?? await query.take(limit);
  for (const row of rows) {
    if (row.workspaceId !== object.workspaceId || !row.type.startsWith("submission.") ||
        (row.state !== "pending" && row.state !== "held")) continue;
    await ctx.db.patch("calvanaReceipts", row._id, { state: "ignored", body: undefined });
  }
  if (result ? !result.isDone : rows.length === limit)
    await ctx.scheduler.runAfter(0, internal.calvana.inbox.clearDeletedFormUpdates, {
      id: object._id, cursor: result?.continueCursor ?? null,
    });
}

export const clearDeletedFormUpdates = internalMutation({
  args: { id: v.id("calvanaObjects"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, cursor }): Promise<void> => {
    const object = await ctx.db.get("calvanaObjects", id);
    if (object?.deleted && object.subjectId.startsWith("sub_")) await retireFormUpdates(ctx, object, cursor);
  },
});

export const commit = internalMutation({
  args: {
    ...receiptArg,
    raw: v.string(),
    generation: v.number(),
    verifiedBaselineAt: v.optional(v.number()),
    importUpcoming: v.optional(v.boolean()),
  },
  handler: async (ctx, { id, raw, generation, verifiedBaselineAt, importUpcoming }) => {
    const row = await ctx.db.get("calvanaReceipts", id);
    if (!row || row.state !== "pending") return;
    const { tenantId, subjectId } = row;
    const tenant = await ctx.db.get("tenants", tenantId);
    const conn = await getCalvana(ctx, tenantId);
    const object = await objectState(ctx, tenantId, subjectId);
    if (
      tenant?.status !== "active" ||
      !conn ||
      conn.workspaceId !== row.workspaceId ||
      conn.generation !== generation ||
      !object
    )
      throw new Error("Stale worker");
    // A verified form deletion doesn't depend on resolving an earlier
    // identity question. The nested apply checks the original sealed event.
    const deletion = row.type === "submission.deleted";
    if (row.subjectId.startsWith("sub_") && object.deleted) return;
    if (object.linkedConflict || (!deletion && (await first(ctx, row, "pending"))?._id !== id)) return;
    if (!row.baseline && await preserveTransfer(ctx, conn, row, object)) return;
    // Mark a verified legacy mapping retry as ordinary before the shared
    // owner guard checks the unresolved transfer queue in this mutation.
    if (!row.baseline && transferEvidence(row)) {
      await ctx.db.patch("calvanaReceipts", id, { transferCheck: false });
    }
    const guard = (row.reviewedBy || row.type === "booking.created")
      ? await reviewGuard(ctx, conn, object) : undefined;
    if (row.protectedDelivery || object.canceledBeforeImport || guard === checkChange || (row.reviewedBy && guard)) {
      await ctx.db.patch("calvanaReceipts", id, { state: "held", reason: checkChange, identityKey: undefined });
      if (row.identityKey) await releaseNextHeldBooking(ctx, row, row.identityKey);
      return;
    }
    if (row.revision <= object.applied) {
      await ctx.db.patch("calvanaReceipts", id, { state: "ignored", body: undefined });
    } else {
      if (!deletion && await earlierHold(ctx, row)) return;
      const event = parseCalvanaEvent(JSON.parse(raw));
      if (
        event.id !== row.eventId ||
        event.type !== row.type ||
        event.workspaceId !== row.workspaceId ||
        event.revision !== row.revision ||
        event.test ||
        (event.subjectId ?? event.id) !== subjectId
      )
        throw new Error("Invalid receipt");
      if (
        event.kind === "booking" &&
        object.baselineAt !== undefined &&
        event.timestamp > object.baselineAt &&
        verifiedBaselineAt !== object.baselineAt
      ) {
        await ctx.db.patch("calvanaReceipts", id, {
          state: "held",
          reason: changedAfterImport,
        });
        return;
      }
      if (row.reviewedBy && !row.proposal && event.kind === "booking" && row.reviewRosterAt !== conn.rosterAt) {
        await ctx.db.patch("calvanaReceipts", id, {
          state: "held", reason: "Calendar hosts changed. Review the booking again.",
          reviewedBy: undefined, reviewedAt: undefined, reviewRosterAt: undefined, identityKey: undefined,
          ...(quietRetry(row) ? { suppressHoldAlert: true } : {}),
        });
        if (row.identityKey) await releaseNextHeldBooking(ctx, row, row.identityKey);
        return;
      }
      // A retry can only refresh the proposal if the roster changed. In
      // particular, don't correlate a staff request under stale consent.
      const refreshOnly = row.reviewedBy && row.proposal && !object.meetingId &&
        event.kind === "booking" && event.type === "booking.created" && row.proposalRosterAt !== conn.rosterAt;
      // A review queued before a deploy or provider switch needs the same
      // guard. Keep the original proposal and body intact for comparison.
      if (!refreshOnly && !importUpcoming && row.reviewedBy && row.proposal && event.kind === "booking" &&
          event.type === "booking.created" && !object.meetingId &&
          await originalNeedsReview(ctx, conn, row, { completed: event.booking })) {
        await ctx.db.patch("calvanaReceipts", id, { state: "held", reason: reviewPerson });
        return;
      }
      // An earlier creation may already have a cancellation queued. Preserve
      // the historical proposal without correlating a staff request or alerting.
      const canceled = guard === checkCancellation;
      const match = !canceled && !refreshOnly && event.kind === "booking" ? await correlate(ctx, row, event) : undefined;
      if (match?.waiting) return;
      // Competing echoes of the same staff create must all reach correlation,
      // so an operator can attach the verified response without a queue cycle.
      if (
        !canceled && !refreshOnly && !match?.command &&
        row.identityKey &&
        row.type === "booking.created" &&
        (await earlierBookingWaiting(ctx, row, row.identityKey))
      ) {
        await ctx.db.patch("calvanaReceipts", id, { state: "held", reason: WAITING_FOR_EARLIER_BOOKING });
        return;
      }
      // A subtransaction rolls back all CRM side effects if a later lifecycle
      // guard holds the booking. The parent still records the reason.
      try {
        if (canceled) throw new ConvexError("Hold: " + OUTSIDE_BOOKING_WINDOW);
        if (refreshOnly) throw new ConvexError("Hold: " + CHANGED_ROUTE);
        const applied: {
          meetingId?: Id<"meetings">;
          leadId?: Id<"leads">;
          ignored?: boolean;
          deleted?: boolean;
        } = await ctx.runMutation(internal.calvana.apply.event, {
          id,
          raw,
          generation,
          commandId: match?.command?._id,
          importUpcoming,
        });
        await recordApplied(ctx, object, row, applied);
      } catch (error) {
        const reason =
          blockedReason(error) ??
          (error instanceof ConvexError && typeof error.data === "string" && error.data.startsWith("Hold: ")
            ? error.data.slice(6, 206)
            : undefined);
        if (!reason) throw error;
        // The verified staff echo can resolve an uncertain request now.
        // Leave the transfer pending for the bounded sweep to retry in order.
        if (reason === waitingForRoster) return;
        // A host may have left the pool during predecessor discovery.
        if (reason === outsideHostPool && row.type === "booking.host_changed" && !match?.command) {
          await ctx.db.patch("calvanaReceipts", id, { state: "held", reason, transferCheck: true });
          if (!object.transferReceiptId)
            await ctx.db.patch("calvanaObjects", object._id, { transferReceiptId: id });
          return;
        }
        const rosterReview = reason === uncertainRoster;
        const historical = rosterReview || reason === OUTSIDE_BOOKING_WINDOW || reason === LATE_BOOKING || reason === CHANGED_ROUTE;
        if (historical && event.kind === "booking") {
          const b = event.booking;
          if (rosterReview && b.bookedAt && b.bookedAt >= conn.checkedAt && b.host &&
              conn.catalog.calendars.some((c) => c.id === b.calendar?.id && !c.hosts.includes(b.host!.id))) {
            await requestRosterCheck(ctx, conn);
          }
          const mapped = conn.mappings?.calendars.find((c) => c.calendarId === b.calendar?.id);
          const program = mapped?.programId && (await ctx.db.get("tenantPrograms", mapped.programId));
          const closerId = conn.mappings?.hosts.find((h) => h.memberId === b.host?.id)?.userId;
          const closer = closerId && (await ctx.db.get("users", closerId));
          await ctx.db.patch("calvanaReceipts", id, {
            reviewedAt: undefined,
            reviewedBy: undefined,
            ...(quietRetry(row) ? { suppressHoldAlert: true } : {}),
            proposalRosterAt: conn.rosterAt,
            proposal: {
              after: b.startAt,
              afterHost: b.host?.name ?? conn.catalog.members.find((m) => m.id === b.host?.id)?.name ?? "Unknown host",
              afterCloser: closer?.tenantId === tenantId ? closer.fullName || closer.email : "No closer mapped",
              program: mapped?.programId === null ? "Direct · unassigned" :
                program?.tenantId === tenantId ? program.name : "Unmapped program",
              setupVersion: tenant.bookingProviderVersion ?? 0,
              status: b.status,
              requiresOwner: false,
            },
          });
          // The proposal and the single opt-in alert commit together. A
          // webhook retry, replay or unsuccessful review cannot notify twice.
          if (!rosterReview && !canceled && !row.proposal && await mayAlert(ctx, row))
            await ctx.scheduler.runAfter(0, internal.slack.heldBookingNotify.post, { receiptId: id });
        }
        await ctx.db.patch("calvanaReceipts", id, {
          state: "held",
          reason,
          ...(historical ? { identityKey: undefined } : {}),
        });
        if (reason === predatesImport && object.driftReceiptId && await linkedHold(ctx, object))
          await holdQueuedCopy(ctx, object);
        if (historical && row.identityKey) await releaseNextHeldBooking(ctx, row, row.identityKey);
        return;
      }
    }
    if (deletion && row.revision > object.applied) {
      await retireFormUpdates(ctx, object);
      return;
    }
    await resumeQueue(ctx, row);
  },
});

// Older retries cleared the hold reason. Keep those quiet when we can
// no longer tell whether the booking was disputed. New retries record
// their eligibility explicitly before clearing the reason.
function quietRetry(row: Receipt) {
  return contactHold(row) || (row.suppressHoldAlert ??
    (row.type === "booking.created" && !row.baseline && !row.proposal &&
      (row.reviewedBy !== undefined || row.reviewedAt !== undefined)));
}

async function mayAlert(ctx: QueryCtx, row: Receipt) {
  if (quietRetry(row)) return false;
  const review = await ctx.db.query("bookingReviews")
    .withIndex("by_tenantId_and_calvanaReceiptId", q =>
      q.eq("tenantId", row.tenantId).eq("calvanaReceiptId", row._id))
    .first();
  return !review;
}

export const heldAlert = internalQuery({
  args: receiptArg,
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get("calvanaReceipts", id);
    if (!row?.proposal || row.reason === uncertainRoster || row.type !== "booking.created" || row.state !== "held" || row.reviewedAt)
      return null;
    const tenant = await ctx.db.get("tenants", row.tenantId);
    if (tenant?.status !== "active" || !await mayAlert(ctx, row)) return null;
    return { tenantId: row.tenantId, start: row.proposal.after };
  },
});

export const review = mutation({
  args: {
    ...receiptArg, decision: v.union(v.literal("retry"), v.literal("dismiss")),
    setupVersion: v.optional(v.number()), proposalRosterAt: v.optional(v.number()), rosterAt: v.optional(v.number()),
  },
  handler: async (ctx, { id, decision, setupVersion, proposalRosterAt, rosterAt }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const row = await ctx.db.get("calvanaReceipts", id);
    if (!row || row.tenantId !== tenant._id || row.state !== "held" || tenant.status !== "active") {
      throw new ConvexError("This item is no longer available.");
    }
    if (row.subjectId.startsWith("sub_") && (await objectState(ctx, tenant._id, row.subjectId))?.deleted)
      throw new ConvexError("This form submission was deleted.");
    if (row.proposal?.requiresOwner) {
      const reviewer = await ctx.db.get("users", userId);
      if (reviewer?.role !== "tenant_master")
        throw new ConvexError("Only the workspace owner can approve this repair.");
      if (decision === "dismiss") throw new ConvexError("Reconcile this invitation before releasing it.");
    }
    if (row.waitingFor) throw new ConvexError("Resolve the pending request first.");
    if (row.protectedDelivery || transferEvidence(row)) throw new ConvexError(checkChange);
    if (await contactReview(ctx, row)) throw new ConvexError("Resolve the contact details before processing this update.");
    const retry = decision === "retry";
    // Retry cannot establish eligibility at booking time. An explicit Skip
    // still goes through the conflict and existing-person checks below.
    if (retry && row.reason === uncertainRoster) throw new ConvexError(uncertainRoster);
    if (retry && row.baseline && row.reason === reviewPerson) throw new ConvexError(reviewPerson);
    const original = row.baseline || (row.type === "booking.created" && row.proposal);
    const update = !row.proposal && row.type.startsWith("booking.");
    if (original || update || row.subjectId.startsWith("bkg_")) {
      const conn = await getCalvana(ctx, tenant._id);
      if (retry && update && rosterAt !== conn?.rosterAt)
        throw new ConvexError("The booking details changed. Open the appointment again before approving it.");
      const obj = await objectState(ctx, tenant._id, row.subjectId);
      if (linkedImport(row, obj)) throw new ConvexError(checkLinkedCall);
      const guard = await reviewGuard(ctx, conn, obj);
      if (guard) throw new ConvexError(guard);
      if (original) {
        if (!conn || conn.workspaceId !== row.workspaceId) throw new ConvexError("Check the booking connection.");
        if (await originalNeedsReview(ctx, conn, row, { dismiss: !retry })) throw new ConvexError(reviewPerson);
      }
    }
    if (retry && (row.proposal?.setupVersion !== setupVersion || row.proposalRosterAt !== proposalRosterAt)) {
      throw new ConvexError("The booking details changed. Open the appointment again before approving it.");
    }
    if (!retry) return dismiss(ctx, row, userId);
    await ctx.db.patch("calvanaReceipts", id, {
      state: "pending", attempts: 0, reviewedBy: userId, reviewedAt: Date.now(),
      reviewRosterAt: update ? rosterAt : undefined,
      ...(update && row.type === "booking.created" && !row.baseline ? { suppressHoldAlert: quietRetry(row) } : {}),
      // Only a previously untouched copy may return to ordinary import if
      // this queued confirmation expires before the worker sees it.
      reason: row.baseline && optionalImport(row, Infinity) ? row.reason : undefined,
    });
    await schedule(ctx, id);
  },
});

async function dismiss(ctx: MutationCtx, row: Receipt, userId: Id<"users">) {
  await ctx.db.patch("calvanaReceipts", row._id, {
    state: "ignored", attempts: 0, body: undefined, reviewedBy: userId, reviewedAt: Date.now(),
  });
  if (row.identityKey) await releaseNextHeldBooking(ctx, row, row.identityKey);
  const next = await first(ctx, row, "pending");
  if (next) await schedule(ctx, next._id);
}

export const dismissHistory = mutation({
  args: { ids: v.array(v.id("calvanaReceipts")) },
  handler: async (ctx, { ids }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    if (!ids.length || ids.length > 20 || new Set(ids).size !== ids.length)
      throw new ConvexError("Select between 1 and 20 different historical imports.");
    const conn = await getCalvana(ctx, tenant._id);
    if (!conn || tenant.status !== "active" || await outstandingCreate(ctx, tenant._id))
      throw new ConvexError("Check the connection and resolve outstanding booking requests first.");
    const cutoff = Date.now() - historyAge;
    // All checks and writes share a transaction. Never partly dismiss a stale selection.
    for (const id of ids) {
      const row = await ctx.db.get("calvanaReceipts", id);
      if (!row || row.tenantId !== tenant._id || row.workspaceId !== conn.workspaceId ||
          !optionalImport(row, cutoff) || await hasRelatedWork(ctx, row))
        throw new ConvexError("One or more appointments need another review. Nothing was dismissed.");
      await dismiss(ctx, row, userId);
    }
    return ids.length;
  },
});
