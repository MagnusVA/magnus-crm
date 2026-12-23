import { ConvexError, type Infer, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { env, type ActionCtx, type QueryCtx } from "../_generated/server";
import { attributionsForMeeting, bookingCloserOf } from "../lib/attribution/dealAttributions";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { positionOf } from "../pipeline/bookingTargets";
import { open, request } from "./api";
import { originalCloser } from "./apply";
import { difference, fingerprint, retention } from "./bookingHistory";
import { checkCalendarHost, evidence, mappedHost } from "./bookings";
import { bookingFields, canonical, deliveryDigest } from "./cancellation";
import { approved } from "./catalog";
import { matchesCommand } from "./commands";
import { parseCalvanaEvent, type CalvanaBooking } from "./events";
import { changedAfterImport, objectState } from "./inbox";
import { bookingSlot, readLinkedHistory, savedSlot, transitionIssue, type HistoryEntry } from "./linkedHistory";
import { snapshotHash } from "./sync";
import { appliedFormDeletion, prospectHistory } from "./objects";
import { prepareMove } from "./transferMoves";
import { importedPrefix, importProposalMatches, matchesImport, type ImportedPrefix } from "./transferImports";
import { outsideHostPool, transferEvidence } from "./transferProtection";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
const digest = (value: unknown) => sha256Hex(canonical(value));

// Only fingerprints cross the action boundary. To apply a change the
// mutation must independently open the retained receipt for that revision.
const fact = v.object({
  id: v.string(), revision: v.number(), type: v.string(), occurredAt: v.number(),
  hash: v.string(), delivery: v.string(), request: v.optional(v.string()),
});
export const transferProof = v.object({
  predecessor: fact, intervening: v.array(fact), slot: v.string(), invitation: v.string(), evidence: v.string(),
  changes: v.array(fact), elapsed: v.boolean(),
});
type Proof = Infer<typeof transferProof>;

function transferActor(conn: Connection, actor: unknown, applied: boolean) {
  if (!isRecord(actor)) return false;
  const shape = { type: actor.type, member_id: null, api_key_id: null, app: null, reason: null };
  if (actor.type === "member") {
    return conn.catalog.members.some((m) => m.id === actor.member_id) &&
      (actor.app === null || (typeof actor.app === "string" && !!actor.app.trim())) &&
      canonical(actor) === canonical({ ...shape, member_id: actor.member_id, app: actor.app });
  }
  if (actor.type === "system") return canonical(actor) === canonical({ ...shape, reason: "offboarding" });
  // A Magnus request must still follow command correlation and eligibility.
  return actor.type === "api_key" && !!conn.keyId && typeof actor.api_key_id === "string" &&
    /^key_[A-Za-z0-9_-]{1,128}$/.test(actor.api_key_id) && (actor.api_key_id !== conn.keyId || applied) &&
    canonical(actor) === canonical({ ...shape, api_key_id: actor.api_key_id });
}

function scheduled({ complete, fields, event: { timestamp, booking: b } }: HistoryEntry) {
  return complete && timestamp >= Date.now() - retention && timestamp <= Date.now() &&
    !!b.bookedAt && !!b.updatedAt && b.bookedAt <= b.updatedAt && b.updatedAt <= timestamp &&
    fields.status === "scheduled" && fields.free === false && fields.outcome === null &&
    fields.attendance === "upcoming";
}

// A matching final host could hide a missing round trip. Prove every leg
// in publication order starting at the applied slot, including intermediate
// hosts. The only differences allowed in the full invitation are listed here.
export function transferStep(conn: Connection, prior: HistoryEntry, next: HistoryEntry, applied: boolean) {
  const { event, fields, previous, actor } = next;
  return scheduled(next) && event.type === "booking.host_changed" && transferActor(conn, actor, applied) &&
    event.revision === prior.event.revision + 1 && event.timestamp > prior.event.timestamp &&
    event.booking.updatedAt! >= prior.event.booking.updatedAt! &&
    event.booking.host!.id !== prior.event.booking.host!.id &&
    canonical(previous) === canonical({ host: prior.fields.host }) &&
    difference(prior.fields, fields).every((key) => key === "host" || key === "updated_at");
}

export async function readTransferHistory(
  ctx: ActionCtx, conn: Connection, id: string, applied: number, deadline: number, reviewedThrough = applied,
  bounds?: ImportedPrefix["bounds"], move = false, deletion?: Awaited<ReturnType<typeof appliedFormDeletion>>,
): Promise<Proof | undefined> {
  const entries: HistoryEntry[] = [];
  const current = () => request(ctx, conn, "/bookings/" + encodeURIComponent(id), {
    history: true, maxResponseBytes: 768 * 1024,
  });
  const { log, raw, cursor } = await readLinkedHistory(ctx, conn, id, "", current,
    true, deadline, false, (entry) => entries.push(entry));
  if (!log.events || !raw || !cursor || Date.now() >= deadline) return;
  const anchor = entries.findIndex(({ event }) => event.revision === applied);
  const initial = entries.findIndex(({ event }) => event.revision === reviewedThrough);
  if (initial < 0 || initial > anchor || anchor === entries.length - 1 || !scheduled(entries[initial])) return;
  if (bounds && (initial !== 0 || !matchesImport(log.events, bounds, anchor))) return;
  const saved = bounds ? entries.findIndex(({ event }) => event.revision === bounds.revision) : anchor;
  if (saved < 0 || saved > anchor) return;
  const ids = new Set<string>();
  const requests = new Map<string, string>();
  for (const [i, entry] of entries.entries()) {
    const { event } = entry;
    if (ids.has(event.id) || (i && event.revision <= entries[i - 1].event.revision)) return;
    ids.add(event.id);
    if (i < initial) continue;
    let prior = entries[i - 1];
    if (deletion && !move) {
      // Keep the original event fingerprints for receipt comparison. At
      // the deletion boundary only the three erased fields may disappear.
      if (event.booking.emptyForm) {
        if (event.timestamp < deletion.occurredAt) return;
        if (i > initial && !prior.event.booking.emptyForm) {
          prior = { ...prior, fields: { ...prior.fields, form: null, submission_id: null, answers: [] } };
        }
      } else if (event.booking.form?.id !== deletion.formId ||
          event.booking.submissionId !== deletion.submissionId || (i > initial && prior.event.booking.emptyForm)) return;
    }
    if (i === initial) continue;
    if (move && i > anchor) {
      if (i !== anchor + 1 || i !== entries.length - 1 || !scheduled(entry) ||
          event.type !== "booking.rescheduled" || event.actor?.type !== "member" ||
          event.actor.memberId !== prior.event.booking.host?.id || event.timestamp <= prior.event.timestamp ||
          transitionIssue(event, entry.actor, entry.fields, entry.previous, prior) ||
          difference(prior.fields, entry.fields).some(k => !["updated_at", "start_at", "end_at"].includes(k))) return;
    } else if (i > anchor || event.type === "booking.host_changed") {
      if (!transferStep(conn, prior, entry, i <= anchor)) return;
      // A completed staff command may be part of the prior assignment
      // history. It cannot authorize a transfer waiting in the queue.
      if (i <= anchor && conn.keyId && event.actor?.apiKeyId === conn.keyId) {
        const b = event.booking;
        // The command reserves today's default duration. The invitation's
        // actual end is proven separately by the slot and every transition.
        requests.set(event.id, await digest([conn.keyId, b.id, b.calendar?.id, b.host?.id, b.startAt]));
      }
    } else {
      // A confirmed replacement keeps its original review. Verify every
      // applied same-slot update between that decision and today's cursor.
      if (!scheduled(entry) || !["booking.updated", "booking.confirmed", "booking.host_joined",
        "booking.prospect_joined"].includes(event.type) ||
        transitionIssue(event, entry.actor, entry.fields, entry.previous, prior)) return;
    }
  }

  const last = entries.at(-1)!;
  const fresh = bookingFields(JSON.parse(raw));
  const delta = difference(last.fields, fresh);
  // Once the slot has ended, the provider can advance attendance without
  // publishing an event. No outcome or other field may change with it.
  const elapsed = delta.length === 1 && delta[0] === "attendance" && fresh.attendance === "unknown" &&
    last.event.booking.endAt! <= Date.now();
  if (delta.length && (move || !elapsed)) return;
  const facts = log.events.map(({ id, revision, type, occurredAt, hash, review }) =>
    ({ id, revision, type, occurredAt, hash, delivery: review!.delivery, request: requests.get(id) }));
  // The stored slot retains the original IDs even when the last applied
  // update was already redacted. Match all remaining slot fields as usual.
  const savedBooking = entries[anchor].event.booking;
  const slot = deletion && !move && savedBooking.emptyForm
    ? await bookingSlot({ ...savedBooking, form: { id: deletion.formId }, submissionId: deletion.submissionId })
    : log.events[anchor].slot;
  return {
    predecessor: facts[anchor], intervening: facts.slice(initial, anchor), changes: facts.slice(anchor + 1),
    elapsed, slot, invitation: await digest(entries[initial].fields),
    evidence: await digest(evidence(entries[saved].event.booking, 0)),
  };
}

// The history check must corroborate an independently signed move. A log
// receipt qualifies only after an exact webhook replay on the other channel.
export function moveCandidate(row: Receipt) {
  return row.type === "booking.rescheduled" && row.state === "held" &&
    (row.fromLog === false || (row.fromLog === true && row.transferCorroborated === true)) &&
    (row.reason === checkCalendarHost || row.reason === changedAfterImport);
}

// A held review either started on the host change itself or applied the
// creation and the pending host change together. Bind both ends of that
// decision before using its receipts as the history of a later move.
function reviewedTransferStart(rows: Receipt[], transfer: Receipt, review: NonNullable<Doc<"calvanaObjects">["heldReview"]>) {
  const audit = transfer.transferAudit;
  if (!audit || audit.stamp !== review.key || audit.verifiedAt !== review.reviewedAt ||
      audit.invitation !== undefined) return;
  const source = rows.find(r => r._id === audit.anchor);
  if (!source || source.baseline || source.state !== "applied" || source.meetingId !== transfer.meetingId ||
      source.protectedDelivery?.kind !== "reviewed" || source.revision >= transfer.revision) return;
  if (review.kind === "transfer") {
    if (review.receiptId !== transfer._id || audit.priorState !== "held" || source.revision !== transfer.revision - 1 ||
        source.reviewedBy || source.reviewedAt !== undefined) return;
  } else if (review.receiptId !== source._id || audit.priorState !== "pending" || source.type !== "booking.created") return;
  return source.revision;
}

// Read the actual tenant, invitation, credit and all outstanding work for
// this booking. A host match alone cannot establish a move.
export async function transferState(ctx: QueryCtx, conn: Connection, id: string) {
  const { tenantId, workspaceId } = conn;
  if (!approved(conn)) return;
  const tenant = await ctx.db.get("tenants", tenantId);
  const obj = await objectState(ctx, tenantId, id);
  if (tenant?.status !== "active" || !obj?.meetingId || obj.workspaceId !== workspaceId ||
      obj.deleted || obj.linkedConflict || obj.canceledBeforeImport || obj.cancellationReviewId ||
      obj.applied < 0 || obj.observed <= obj.applied || obj.observed - obj.applied > 11) return;
  const audit = obj.linkedReview;
  const originalImport = !audit && obj.baselineAt !== undefined;
  if (originalImport && env.CALVANA_TRANSFER_IMPORTS_DISABLED === "1") return;
  if (audit || obj.reviewedThrough !== undefined) {
    if (!audit || audit.effect !== "move" || audit.through > obj.applied || !audit.terminal) return;
  }
  const meeting = await ctx.db.get("meetings", obj.meetingId);
  if (!meeting || meeting.tenantId !== tenantId || meeting.bookingProvider !== "calvana" ||
      meeting.calvanaBookingId !== id || meeting.status !== "scheduled" || !meeting.calvanaHostId ||
      !meeting.calvanaCalendarId || !meeting.calvanaProspectId || !meeting.assignedCloserId ||
      (obj.prospectId && obj.prospectId !== meeting.calvanaProspectId) ||
      (obj.formId && obj.formId !== meeting.calvanaFormId) ||
      conn.rosterPending?.calendarIds.includes(meeting.calvanaCalendarId) ||
      conn.catalog.calendars.filter((c) => c.id === meeting.calvanaCalendarId && c.active).length !== 1) return;
  const deal = await ctx.db.get("opportunities", meeting.opportunityId);
  if (deal?.tenantId !== tenantId || deal.leadId !== obj.leadId) return;
  const position = positionOf(deal);
  if (position !== "booked" && position !== "won") return;
  // A sale completes the paid call. It can leave another invitation on
  // the same deal scheduled and still subject to Calvana host changes.
  const payments = await readLiveQueryRows(ctx.db.query("paymentRecords")
    .withIndex("by_opportunityId_and_recordedAt", (q) => q.eq("opportunityId", deal._id)), 50);
  if (payments.capped || payments.rows.some((p) => p.tenantId !== tenantId || p.meetingId === meeting._id)) return;
  if (position === "won") {
    const siblingId = payments.rows.find((p) => p.meetingId)?.meetingId;
    const sibling = siblingId && await ctx.db.get("meetings", siblingId);
    if (sibling?.tenantId !== tenantId || sibling.opportunityId !== deal._id) return;
  } else if (payments.rows.length) return;
  const lead = await ctx.db.get("leads", deal.leadId);
  const credits = await attributionsForMeeting(ctx, tenantId, meeting._id);
  if (lead?.tenantId !== tenantId || !bookingCloserOf(meeting, credits)) return;
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", id)), 50, undefined, 4 * 1024 * 1024);
  if (capped || rows.some((r) => r.workspaceId !== workspaceId ||
      (r.protectedDelivery && ["conflict", "change", "snapshot"].includes(r.protectedDelivery.kind)))) return;
  const commands = await readLiveQueryRows(ctx.db.query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("providerBookingId", id)), 50);
  if (commands.capped || commands.rows.some((c) => c.state === "sending" || c.state === "uncertain")) return;
  const active = rows.filter((r) => r.state === "pending" || r.state === "held");
  // A verified replacement starts a new slot. Keep the human decision
  // on the earlier slot immutable and require the new move's own seal.
  const [moved, duplicateMove] = rows.filter(r => r.meetingId === meeting._id &&
    r.type === "booking.rescheduled" && r.state === "applied" && r.transferAudit?.invitation);
  if (duplicateMove || (audit && audit.final !== meeting._id && !moved)) return;
  if (moved) {
    const source = rows.find(r => r._id === moved.transferAudit!.anchor);
    if (!source || !meeting.rescheduledFromMeetingId || source.meetingId !== meeting.rescheduledFromMeetingId ||
        source.state !== "applied" || source.revision !== moved.revision - 1 || moved.revision > obj.applied ||
        moved.protectedDelivery?.kind !== "transfer" || (audit && moved.revision <= audit.through)) return;
  }
  const move = active.some(moveCandidate);
  if (move && (env.CALVANA_TRANSFER_IMPORTS_DISABLED === "1" || obj.transferReceiptId ||
      (!audit && obj.transferThrough === undefined) || position !== "booked")) return;
  const copies = active.filter((r) => r.baseline);
  const [copy] = copies;
  if (copies.length > 1 || obj.driftReceiptId !== copy?._id ||
      (copy && !untouchedCopy(copy, meeting, move))) return;
  const priorTransfer = (originalImport || (move && !audit)) && !moved ? obj.transferThrough : undefined;
  let reviewStart: number | undefined;
  const needsPrefix = originalImport && !moved && priorTransfer === undefined;
  const imported = needsPrefix ? await importedPrefix(ctx, conn, obj, meeting, rows) : undefined;
  if (typeof imported === "string") return;
  const start = imported?.through.revision ?? obj.applied;
  const queue = active.filter((r) => !r.baseline && !imported?.prefix.includes(r));
  // The first delivery may be the last revision. The earlier on-calendar
  // leg of a reviewed replacement can have failed its individual live GET
  // because the subsequent transfer was already visible in Calvana.
  const tracked = obj.transferReceiptId ? queue.find((r) => r._id === obj.transferReceiptId) : queue.find(transferEvidence);
  if (move ? queue.length !== 1 || !moveCandidate(queue[0]) :
      (!imported || obj.transferReceiptId) && (!tracked || !transferEvidence(tracked))) return;
  if (!queue.length || queue.length !== obj.observed - start || queue.some((r, i) =>
        (!move && r.type !== "booking.host_changed") || r.revision !== start + i + 1 || !r.body || r.waitingFor ||
        r.reviewedBy || r.reviewedAt !== undefined || r.proposal || r.protectedDelivery || r.coveredBy ||
        (!move && r.state === "held" && !(r.reason === outsideHostPool && transferEvidence(r)) &&
          !(audit && tracked && r.reason === changedAfterImport && r.revision < tracked.revision)))) return;
  const receipts = rows.filter((r) => r.revision >= start && r.protectedDelivery?.kind !== "alias");
  const [anchor] = receipts;
  if (receipts.length !== queue.length + 1 || !anchor || anchor.baseline || anchor.revision !== start) return;
  if (imported) {
    if (anchor._id !== imported.through._id) return;
  } else {
    if (anchor.state !== "applied" || anchor.meetingId !== meeting._id ||
        anchor.type !== obj.lastType || anchor.occurredAt !== obj.lastEventAt) return;
    if (priorTransfer !== undefined) {
      // Live processing may have applied another in-pool transfer. Verify
      // the entire interval back to the last verified assignment.
      const transfer = rows.find(r => r.revision === priorTransfer && r.protectedDelivery?.kind === "transfer");
      if (!transfer?.transferAudit || transfer.type !== "booking.host_changed") return;
      const review = move && obj.heldReview && obj.heldReview.through >= priorTransfer ? obj.heldReview : undefined;
      if (review) {
        reviewStart = reviewedTransferStart(rows, transfer, review);
        if (reviewStart === undefined || review.through > anchor.revision) return;
      }
      const first = reviewStart ?? priorTransfer;
      const intervening = rows.filter(r => r.revision >= first && r.revision <= anchor.revision &&
        r.protectedDelivery?.kind !== "alias");
      if (!intervening.length || intervening.length !== anchor.revision - first + 1) return;
      for (const [i, r] of intervening.entries()) {
        if (r.revision !== first + i || r.state !== "applied" || r.meetingId !== meeting._id ||
            r.baseline || r.coveredBy || (r !== transfer && r.transferAudit)) return;
        if (review && r.revision <= review.through) {
          // Only a standalone transfer starts with an already-applied,
          // sealed predecessor. Other reviewed rows carry the admin audit.
          if (r !== transfer) {
            const creation = i === 0 && r.type === "booking.created";
            if (r.protectedDelivery?.kind !== "reviewed" ||
                !(creation || r.type === "booking.updated" || r.type === "booking.confirmed")) return;
          }
          if ((i > 0 || review.kind !== "transfer") &&
              (r.reviewedBy !== review.reviewedBy || r.reviewedAt !== review.reviewedAt)) return;
        } else if (r.reviewedBy || r.reviewedAt !== undefined || (i > 0 && r.protectedDelivery) ||
            (r.type !== "booking.host_changed" && !(move && i > 0 && ["booking.updated", "booking.confirmed",
              "booking.host_joined", "booking.prospect_joined"].includes(r.type)))) return;
      }
    }
  }

  // Repeated snapshots, transport retries and the worker's own lease must
  // not turn an unchanged failed comparison into a new candidate.
  // Equivalent delivery IDs are checked at commit below. They add no new
  // assignment evidence and must not reopen an exhausted attempt budget.
  const sources = rows.filter((r) => r.protectedDelivery?.kind !== "alias");
  const retained = await Promise.all(sources.map(async ({
    body, attempts: _attempts, transferCorroborated: _corroborated, ...r
  }) => [r, body && await sha256Hex(body)]));
  // Billing can review a sibling's sale independently. Bind only the
  // payment links used to establish that this invitation is separate.
  const paymentLinks = payments.rows.map(p => [p._id, p.tenantId, p.meetingId] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  // Bind the exception to this invitation's applied deletion and re-read
  // the same evidence inside verifiedTransfers before the first write.
  let deletion = !move ? await appliedFormDeletion(ctx, conn, meeting) : undefined;
  if (deletion) {
    const contact = await prospectHistory(ctx, tenantId, meeting.calvanaProspectId, obj, meeting.calvanaSubmissionId);
    const sameHandoff = obj.heldReview?.kind === "setter" && deletion.setterReceiptId === obj.heldReview.receiptId;
    if ((!contact.restricted && !sameHandoff) || contact.capped) deletion = undefined;
  }
  const stamp = await digest([conn._id, workspaceId, conn.generation, conn.approvedAt, conn.rosterAt, conn.keyId,
    ...(deletion ? [deletion] : []),
    conn.mappings, conn.catalog, tenant.bookingProviderVersion,
    { ...obj, checkedAt: undefined, transferAttempt: undefined }, meeting, deal,
    lead._id, credits, paymentLinks, retained, commands.rows,
    // A legacy applied proposal could exhaust its attempts in the former
    // full-label comparison. Recheck only that newly supported format.
    ...(imported && imported.copy.proposal?.attendance === undefined ? ["original-schedule-fields"] : []),
  ]);
  return { stamp, obj, meeting, deal, lead, credits, rows, queue, anchor, copy, imported, priorTransfer, deletion,
    commands: commands.rows, move, moved, reviewStart,
    through: moved?.revision ?? audit?.through ?? reviewStart ?? priorTransfer ?? obj.applied };
}

export function untouchedCopy(row: Receipt, m: Doc<"meetings">, move: boolean) {
  const p = row.proposal;
  return row.state === "held" && row.type === "booking.snapshot" && row.revision === -1 &&
    !row.reviewedBy && row.reviewedAt === undefined && !row.attempts && !row.waitingFor &&
    !row.coveredBy && !row.protectedDelivery && !!row.snapshotHash && !!row.bindingHash &&
    row.eventId === "snapshot:" + row.subjectId + ":" + row.snapshotHash + ":" + row.bindingHash &&
    p?.requiresOwner && p.fromId === m._id && p.status === "scheduled" &&
    p.before === m.scheduledAt && (move ? p.after !== m.scheduledAt && !transferEvidence(row) &&
      !row.body && !row.meetingId && !row.transferAudit && !row.identityKey :
      p.after === m.scheduledAt);
}

export type TransferState = NonNullable<Awaited<ReturnType<typeof transferState>>>;
export async function agreesWithCopy(conn: Connection, state: Pick<TransferState, "copy" | "meeting">, b: CalvanaBooking) {
  const { copy, meeting } = state;
  if (!copy || copy.snapshotHash !== await snapshotHash(b)) return false;
  const name = (id?: string) => conn.catalog.members.find((member) => member.id === id)?.name;
  return canonical(copy.proposal) === canonical({
    requiresOwner: true, fromId: meeting._id, status: b.status, before: meeting.scheduledAt, after: b.startAt,
    beforeHost: name(meeting.calvanaHostId), afterHost: name(b.host?.id), attendance: b.attendance,
    calendar: conn.catalog.calendars.find((c) => c.id === b.calendar?.id)?.name,
    form: conn.catalog.forms.find((f) => f.id === b.form?.id)?.name,
  });
}

async function agreesWithImport(conn: Connection, copy: Receipt, b: CalvanaBooking) {
  const afterHost = conn.catalog.members.find(m => m.id === b.host?.id)?.name;
  const calendar = conn.catalog.calendars.find(c => c.id === b.calendar?.id)?.name;
  const form = conn.catalog.forms.find(f => f.id === b.form?.id)?.name;
  return !!afterHost && !!calendar && (!b.form || !!form) && copy.snapshotHash === await snapshotHash(b) &&
    !!b.startAt && b.status === "scheduled" && b.attendance === "upcoming" &&
    importProposalMatches(copy, b.startAt, afterHost, calendar, form);
}

function sameFact(row: Receipt, fact: Proof["predecessor"]) {
  return row.eventId === fact.id && row.type === fact.type && row.revision === fact.revision &&
    row.occurredAt === fact.occurredAt && (!row.replayedDigest || row.replayedDigest === fact.delivery);
}

async function readDelivery(conn: Connection, row: Receipt, fact: Proof["predecessor"]) {
  if (!sameFact(row, fact) || !row.body) return;
  try {
    const raw = JSON.parse(await open(conn, "event:" + row.eventId, row.body));
    const event = parseCalvanaEvent(raw);
    if (event.kind !== "booking" || event.test || event.workspaceId !== conn.workspaceId ||
        event.subjectId !== row.subjectId || event.type !== row.type || event.id !== row.eventId ||
        event.revision !== row.revision || (event.type === "booking.created" ? event.booking.bookedAt :
          event.timestamp) !== row.occurredAt || await deliveryDigest(raw) !== fact.delivery) return;
    const { fields, hash } = await fingerprint(raw);
    if (hash === fact.hash) return { event, fields };
  } catch {
    return;
  }
}

async function assignment(ctx: QueryCtx, conn: Connection, host: string) {
  if (conn.catalog.members.filter((m) => m.id === host).length !== 1 ||
      conn.mappings?.hosts.filter((h) => h.memberId === host).length !== 1) return;
  const user = await mappedHost(ctx, conn, host);
  if (conn.mappings.hosts.filter((h) => h.userId === user._id).length === 1) return user._id;
}

export async function verifiedTransfers(
  ctx: QueryCtx, conn: Connection, id: string, stamp: string, proof: Proof,
) {
  const state = await transferState(ctx, conn, id);
  if (!state || state.stamp !== stamp) return;
  const { obj, anchor, queue, meeting, commands, copy, rows, imported } = state;
  const audit = obj.linkedReview;
  const previous = proof.predecessor;
  if (proof.slot !== await savedSlot(meeting) || queue.length !== proof.changes.length ||
      !meeting.calvanaEvidence || (proof.elapsed && meeting.scheduledAt + meeting.durationMinutes * 60_000 > Date.now()))
    return;
  const { through } = state;
  if (previous.revision !== anchor.revision || proof.intervening.length !== anchor.revision - through) return;
  const facts = [...proof.intervening, previous];
  const prefix = [];
  for (const [i, fact] of facts.entries()) {
    const [row, duplicate] = rows.filter((r) => r.revision === through + i && r.protectedDelivery?.kind !== "alias");
    if (duplicate || !row || !sameFact(row, fact) || row.baseline || row.coveredBy) return;
    const delivery = row.body && await readDelivery(conn, row, fact);
    if (row.body && !delivery) return;
    if (fact.request !== undefined) {
      const [sent, other] = commands.filter(c => c.eventId === fact.id);
      if (!i || state.priorTransfer === undefined || row.type !== "booking.host_changed" ||
          !sent || other || sent.provider !== "calvana" || sent.operation !== "change_host" ||
          sent.state !== "sent" || sent.meetingId !== meeting._id || sent.expectedRevision !== fact.revision - 1 ||
          sent.generation > conn.generation || !conn.keyId || sent.keyId !== conn.keyId ||
          fact.request !== await digest([sent.keyId, sent.providerBookingId, sent.calendarId,
            sent.hostId, sent.start])) return;
    }
    if (imported) {
      // Only the ignored creation can lack a retained body. The setup,
      // proposal and exact invitation must all describe the imported slot.
      if (row._id !== imported.prefix[i]?._id || (i && !delivery)) return;
      if (row._id === imported.anchor._id) {
        if (!delivery || !await agreesWithImport(conn, imported.copy, delivery.event.booking)) return;
      }
      const after = row.occurredAt > imported.bounds.baselineAt;
      if (after && (!delivery || delivery.event.type !== "booking.confirmed" ||
          delivery.event.booking.confirmation?.confirmed !== true)) return;
      prefix.push({ row, delivery: fact.delivery, confirmation: after && delivery ? delivery.event : undefined });
      continue;
    }
    if (row.state !== "applied" || row.meetingId !== meeting._id) return;
    if (state.moved && !i) {
      const prior = row.protectedDelivery;
      if (row._id !== state.moved._id || row.transferAudit?.invitation !== proof.invitation ||
          prior?.kind !== "transfer" || prior.providerId !== fact.id ||
          prior.revision !== fact.revision || prior.digest !== fact.delivery) return;
    } else if (audit && !i) {
      if (audit.terminal !== proof.invitation || row.protectedDelivery?.kind !== "reviewed" ||
          row.protectedDelivery.digest !== fact.delivery ||
          !audit.events.some((e) => e.receipt === row._id && e.action === "applied")) return;
    } else if (obj.heldReview && row.protectedDelivery?.kind === "reviewed") {
      // For a move, transferState already checked the complete review
      // interval. A later host change still needs the exact terminal row.
      if (state.reviewStart === undefined && (i || row._id !== anchor._id || row.revision !== obj.heldReview.through ||
          row.reviewedBy !== obj.heldReview.reviewedBy || row.reviewedAt !== obj.heldReview.reviewedAt)) return;
      const prior = row.protectedDelivery;
      if (prior.providerId !== fact.id || prior.revision !== fact.revision || prior.digest !== fact.delivery) return;
    } else if (row.protectedDelivery) {
      const prior = row.protectedDelivery;
      if (prior.kind !== "transfer" || !row.transferAudit || row.type !== "booking.host_changed" ||
          prior.providerId !== fact.id || prior.revision !== fact.revision || prior.digest !== fact.delivery) return;
    }
  }
  const heldEvidence = {
    calvanaConfirmed: meeting.calvanaConfirmed, calvanaFree: meeting.calvanaFree,
    calvanaEvidence: { ...meeting.calvanaEvidence, updatedAt: 0 },
  };
  if (proof.evidence !== await digest(heldEvidence)) {
    if (!proof.elapsed || heldEvidence.calvanaEvidence.attendance !== "unknown" ||
        proof.evidence !== await digest({ ...heldEvidence,
          calvanaEvidence: { ...heldEvidence.calvanaEvidence, attendance: "upcoming" } })) return;
  }
  // Exact replay aliases are history, not another leg of the transfer.
  for (const r of rows) {
    if (r.protectedDelivery?.kind !== "alias" || r.revision < (imported ? obj.applied : through)) continue;
    const i = r.revision - anchor.revision - 1;
    const fact = i < 0 ? facts[r.revision - through] : proof.changes[i];
    const original = i >= 0 ? queue[i] : rows.find(other => other.revision === r.revision &&
      other.protectedDelivery?.kind !== "alias");
    if (!fact || !original || r.coveredBy !== original._id || r.state !== "ignored" ||
        r.type !== "booking.replay" || r.body || r.baseline || r.reviewedBy || r.reviewedAt || r.proposal ||
        r.protectedDelivery.providerId !== r.eventId || r.eventId === fact.id || r.occurredAt !== fact.occurredAt ||
        r.protectedDelivery.digest !== fact.delivery || r.protectedDelivery.revision !== r.revision) return;
  }

  try {
    let host = meeting.calvanaHostId!;
    let closer = meeting.assignedCloserId!;
    const booked = await originalCloser(ctx, meeting, queue[0]);
    const legs = [];
    let replacement: Awaited<ReturnType<typeof prepareMove>>;
    let covered: Receipt | undefined;
    let obsolete = false;
    for (const [i, row] of queue.entries()) {
      const fact = proof.changes[i];
      if (fact.request !== undefined) return;
      const delivery = await readDelivery(conn, row, fact);
      if (!delivery) return;
      const { event, fields } = delivery;
      if (commands.some((c) => c.eventId === event.id || matchesCommand(c, event))) return;
      if (state.move) {
        if (proof.elapsed || await assignment(ctx, conn, host) !== closer ||
            (copy && (copy.occurredAt !== event.booking.bookedAt || event.timestamp > copy.receivedAt ||
              !await agreesWithCopy(conn, state, event.booking)))) return;
        const invitation = await digest(fields);
        if (copy?.snapshotInvitation !== undefined) {
          if (copy.snapshotInvitation !== invitation) return;
          covered = row;
        } else if (copy) obsolete = true;
        replacement = await prepareMove(ctx, conn, state, event, invitation, fact.delivery);
        if (!replacement) return;
        continue;
      }
      if (event.type !== "booking.host_changed" || event.previous?.host?.id !== host || !event.booking.host) return;
      if (!i) {
        // The slot and authenticated predecessor establish who held the
        // invitation. Deactivating that user can remove their mapping.
        const prior = conn.mappings!.hosts.filter((h) => h.memberId === host);
        if (prior.length > 1 || (prior.length && prior[0].userId !== closer) ||
            (await ctx.db.get("users", closer))?.tenantId !== conn.tenantId) return;
      }
      host = event.booking.host.id;
      const next = await assignment(ctx, conn, host);
      if (!next || next === closer) return;
      if (copy && await agreesWithCopy(conn, state, event.booking)) {
        if (covered || obsolete || event.timestamp > copy.receivedAt) return;
        if (copy.snapshotInvitation !== undefined) {
          if (copy.snapshotInvitation !== await digest(fields)) return;
          covered = row;
        } else {
          // An old proposal never recorded the complete invitation. It can
          // expire only when its entire saved decision matches the verified
          // terminal slot. Do not mark it as covered by a particular event.
          if (i !== queue.length - 1 || proof.elapsed) return;
          obsolete = true;
        }
      }
      legs.push({ row, event, from: closer, to: next, delivery: fact.delivery });
      closer = next;
    }
    if (copy && !covered && !obsolete) return;
    return { state, legs, booked, covered, obsolete, prefix, replacement };
  } catch (error) {
    if (!(error instanceof ConvexError && String(error.data).startsWith("Hold: "))) throw error;
  }
}
