import { ConvexError, v, type ObjectType } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import {
  env,
  internalAction,
  internalMutation,
  mutation,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { sha256Hex } from "../lib/secretBox";
import { getCalvana, requireBookingAdmin } from "../lib/bookingProvider";
import { request } from "./api";
import { book, bookingInputs, evidence, hold, type ReviewedTarget } from "./bookings";
import { applySlot } from "./apply";
import { CalvanaError } from "./client";
import { CATALOG_REFRESH_INTERVAL } from "./catalog";
import { discardSetup } from "./connections";
import { parseCalvanaBooking, type CalvanaBooking } from "./events";
import { slotContact, type SlotContact } from "./objects";
import { originalImport, reviewPerson } from "./inboxQueue";
import { outsidePool, transferCopy, transferEvidence, transferOutstanding } from "./transferProtection";
import { inspectBookingIdentity } from "../leads/identityResolution";
import { outsideInitialWindow } from "./routeHistory";
import { currentSubmission, holdLinkedImport, ingest, objectState } from "./inbox";
import { bookingFields, canonical, checkChange, linkedHold, observeAfterCancellation, reviewOnly } from "./cancellation";

const minute = 60_000;
const day = 1440 * minute;
export const page = z.object({
  data: z.array(z.unknown()),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});
const tenantId = v.id("tenants");
const worker = { tenantId, generation: v.number() };
type Connection = Doc<"calvanaConnections">;

export const tick = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const batch = await ctx.db
      .query("calvanaConnections")
      .paginate({ cursor: args.cursor ?? null, numItems: 12 });
    for (const c of batch.page) {
      const tenantId = c.tenantId;
      if ((await ctx.db.get("tenants", tenantId))?.status !== "active") continue;
      await ctx.scheduler.runAfter(0, internal.calvana.sync.pull, { tenantId });
      if (now - c.checkedAt >= CATALOG_REFRESH_INTERVAL) {
        // Leave the queued job compatible with the previous worker. The job
        // chooses the current connection and rechecks freshness when it runs.
        await ctx.scheduler.runAfter(20_000, internal.calvana.connections.refreshScheduled, { tenantId });
      }
      const scope = { tenantId, connectionId: c._id, generation: c.generation };
      await ctx.scheduler.runAfter(3_000, internal.calvana.sync.sweepStale, scope);
      // Keep provider history reads clear of the ordinary pull and catalog refresh.
      if (env.CALVANA_TRANSFER_RECOVERY_DISABLED !== "1") {
        await ctx.scheduler.runAfter(30_000, internal.calvana.transferRecovery.sweep, { ...scope, state: "held" });
        await ctx.scheduler.runAfter(60_000, internal.calvana.transferRecovery.sweep, { ...scope, state: "pending" });
        if (env.CALVANA_TRANSFER_IMPORTS_DISABLED !== "1")
          await ctx.scheduler.runAfter(90_000, internal.calvana.transferRecovery.sweep, { ...scope, state: "moves" });
      }
    }
    if (!batch.isDone)
      await ctx.scheduler.runAfter(0, internal.calvana.sync.tick, { cursor: batch.continueCursor });
    const expired = await ctx.db
      .query("calvanaSetups")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
      .take(25);
    for (const row of expired) {
      if ((await ctx.db.get("tenants", row.tenantId))?.status !== "suspended") await discardSetup(ctx, row);
    }
  },
});

// Give each tenant one bounded page per tick. An older held event can
// keep its successors pending indefinitely, so continue past them even
// when they fill a page and have identical receipt times.
export const sweepStale = internalMutation({
  args: { ...worker, connectionId: v.id("calvanaConnections") },
  handler: async (ctx, args) => {
    const { tenantId, connectionId, generation } = args;
    const c = await getCalvana(ctx, tenantId);
    if (!c || c._id !== connectionId || c.generation !== generation ||
        (await ctx.db.get("tenants", tenantId))?.status !== "active") return;
    const saved = await ctx.db.query("calvanaReceiptSweeps")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId)).unique();
    const progress = saved?.connectionId === connectionId && saved.generation === generation ? saved : null;
    const cutoff = progress?.cutoff ?? Date.now() - 5 * minute;
    const stale = await ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_receivedAt", (q) =>
        q.eq("tenantId", tenantId).eq("state", "pending").lt("receivedAt", cutoff))
      .paginate({ cursor: progress?.cursor ?? null, numItems: 30, maximumBytesRead: 2 * 1024 * 1024 });
    // Spread retries between the immediate event pull and the catalog refresh.
    for (const [index, row] of stale.page.entries()) {
      await ctx.scheduler.runAfter((index + 1) * 500, internal.calvana.inbox.process, { id: row._id });
    }
    if (stale.isDone) {
      if (saved) await ctx.db.delete("calvanaReceiptSweeps", saved._id);
    } else {
      const next = { ...args, cutoff, cursor: stale.continueCursor };
      if (saved) await ctx.db.patch("calvanaReceiptSweeps", saved._id, next);
      else await ctx.db.insert("calvanaReceiptSweeps", next);
    }
  },
});

// A checkpoint and the receipts before it cannot straddle a key replacement.
// If a job dies before saving the cursor its next run replays the same IDs.
export const checkpoint = internalMutation({
  args: {
    ...worker,
    checkedAt: v.optional(v.number()),
    which: v.union(v.literal("events"), v.literal("snapshot"), v.literal("scan")),
    previous: v.optional(v.string()),
    next: v.optional(v.string()),
    from: v.number(),
    at: v.number(),
    more: v.boolean(),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const c = await getCalvana(ctx, args.tenantId);
    if (!c || c.generation !== args.generation) return;
    // A scope refresh can rewind two initially empty cursors to empty again.
    if (args.checkedAt !== undefined && c.checkedAt !== args.checkedAt) return;
    const events = args.which === "events";
    const scan = args.which === "scan";
    if (
      c.error === "insufficient_scope" ||
      (events ? c.syncCursor : scan ? c.scanCursor : c.snapshotCursor) !== args.previous
    )
      return;
    if (events && c.syncSince !== undefined && c.syncSince !== args.from) return;
    if (args.error) {
      const reset = args.error === "invalid_cursor";
      await ctx.db.patch("calvanaConnections", c._id, {
        syncError: args.error,
        ...(!reset
          ? {}
          : events
            ? {
                syncCursor: undefined,
                syncSince: Math.max(c.connectedAt - 1, Date.now() - 30 * day),
                snapshotCursor: undefined,
                snapshotSince: undefined,
                snapshotStartedAt: undefined,
              }
            : scan
              ? { scanCursor: undefined }
              : { snapshotCursor: undefined, snapshotSince: undefined, snapshotStartedAt: undefined }),
      });
      return;
    }
    if (events) {
      if (args.at < (c.lastSyncAt ?? 0)) return;
      await ctx.db.patch("calvanaConnections", c._id, {
        syncCursor: args.next,
        syncSince: args.from,
        lastSyncAt: args.at,
        syncError: undefined,
      });
    } else if (scan) {
      if (c.scanFrom !== undefined && c.scanFrom !== args.from) return;
      await ctx.db.patch("calvanaConnections", c._id, {
        scanCursor: args.more ? args.next : undefined,
        scanFrom: args.more ? args.from : undefined,
        lastScanAt: args.more ? c.lastScanAt : args.at,
      });
    } else {
      if (c.snapshotSince !== undefined && args.from !== c.snapshotSince) return;
      await ctx.db.patch("calvanaConnections", c._id, {
        snapshotCursor: args.more ? args.next : undefined,
        snapshotStartedAt: args.more ? (c.snapshotStartedAt ?? args.at) : undefined,
        snapshotSince: args.more
          ? args.from
          : Math.max(args.from, (c.snapshotStartedAt ?? args.at) - 5 * minute),
      });
    }
    if (args.more) await ctx.scheduler.runAfter(2_000, internal.calvana.sync.pull, { tenantId: c.tenantId });
  },
});

export function sameSlot(m: Doc<"meetings">, b: CalvanaBooking, contact: SlotContact = "unchanged") {
  return (
    m.calvanaBookingId === b.id &&
    b.startAt === m.scheduledAt &&
    b.endAt === m.scheduledAt + m.durationMinutes * 60_000 &&
    b.host?.id === m.calvanaHostId &&
    b.calendar?.id === m.calvanaCalendarId &&
    b.prospect?.id === m.calvanaProspectId &&
    contact !== "conflict" &&
    (contact === "deleted" || b.form?.id === m.calvanaFormId) &&
    (m.status === "canceled" ? b.status === "cancelled" : b.status === "scheduled")
  );
}

export function snapshotHash(b: CalvanaBooking) {
  return sha256Hex(
    JSON.stringify([
      b.id,
      b.status,
      b.calendar?.id,
      b.form?.id,
      b.submissionId,
      b.startAt,
      b.endAt,
      b.host?.id,
      b.bookedAt,
      b.updatedAt,
      b.prospect?.id,
      b.prospect?.email,
      b.prospect?.phone,
    ]),
  );
}

/** Local evidence the operator reviewed. A new event, work item, change of
 * owner or invitation must invalidate the preview before it can be applied. */
export async function repairContext(
  ctx: QueryCtx,
  conn: Connection,
  booking: Pick<CalvanaBooking, "id">,
  obj: Doc<"calvanaObjects"> | null,
) {
  const meeting = obj?.meetingId ? await ctx.db.get("meetings", obj.meetingId) : null;
  const deal = meeting && (await ctx.db.get("opportunities", meeting.opportunityId));
  if (
    (obj && obj.workspaceId !== conn.workspaceId) ||
    (meeting &&
      (meeting.tenantId !== conn.tenantId ||
        meeting.calvanaBookingId !== booking.id ||
        !deal ||
        deal.tenantId !== conn.tenantId))
  )
    hold("Check the invitation's workspace.");
  const outstanding = (state: "pending" | "held") =>
    ctx.db
      .query("calvanaReceipts")
      .withIndex("by_tenantId_and_subjectId_and_state_and_revision", (q) =>
        q.eq("tenantId", conn.tenantId).eq("subjectId", booking.id).eq("state", state).gte("revision", 0),
      );
  const held = obj ? await outstanding("held").take(26) : [];
  const pending = obj ? await outstanding("pending").first() : null;
  const commands = await ctx.db
    .query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", conn.tenantId).eq("providerBookingId", booking.id),
    )
    .order("desc")
    .take(51);
  const blocked =
    // Observing a later difference is still useful while the original
    // update is held. Only adoption would discard that evidence.
    (obj?.meetingId ? !!obj.linkedConflict || !!obj.canceledBeforeImport : await reviewOnly(ctx, conn, obj)) ||
    !!pending ||
    held.length > 25 ||
    held.some((e) => e.waitingFor || e.type === "booking.created") ||
    commands.some((c) => c.state === "uncertain" || c.state === "sending");
  const binding = await sha256Hex(
    JSON.stringify([
      conn.generation,
      conn.approvedAt,
      ...(conn.rosterAt === undefined ? [] : [conn.rosterAt]),
      conn.mappings,
      obj?.observed,
      obj?.applied,
      obj?.reviewedThrough,
      meeting?._id,
      meeting?.scheduledAt,
      meeting?.calvanaHostId,
      meeting?.assignedCloserId,
      meeting?.bookingProgramId,
      meeting?.status,
      deal?._id,
      deal?.assignedCloserId,
      deal?.stage,
      deal?.outcome,
      deal?.updatedAt,
      held.map((e) => e._id),
      pending?._id,
      commands.map((c) => [c._id, c.state, c.updatedAt]),
    ]),
  );
  return { meeting, deal, held, blocked, binding };
}

export async function retireMatchingCopy(ctx: MutationCtx, obj: Doc<"calvanaObjects">, at: number) {
  if (obj.driftReceiptId) {
    const drift = await ctx.db.get("calvanaReceipts", obj.driftReceiptId);
    if (drift?.tenantId === obj.tenantId && drift.state === "held") {
      if (transferEvidence(drift)) return;
      await ctx.db.patch("calvanaReceipts", drift._id, {
        state: "ignored",
        reason: "Verified against the current invitation.",
      });
    }
  }
  await ctx.db.patch("calvanaObjects", obj._id, { checkedAt: at, driftReceiptId: undefined });
}

export const observe = internalMutation({
  args: { ...worker, raw: v.string(), at: v.number(), sourceSubmission: v.optional(v.id("calvanaReceipts")) },
  handler: async (ctx, args) => {
    const conn = await getCalvana(ctx, args.tenantId);
    if (
      !conn?.mappings ||
      conn.generation !== args.generation ||
      (await ctx.db.get("tenants", args.tenantId))?.status !== "active"
    )
      return;
    const raw = JSON.parse(args.raw);
    const b = parseCalvanaBooking(raw);
    if (args.sourceSubmission && !await currentSubmission(ctx, conn, args.sourceSubmission, b.id)) return;
    const obj = await objectState(ctx, args.tenantId, b.id);
    if (obj?.linkedConflict || (obj?.linkedReview && args.at <= obj.linkedReview.reviewedAt) ||
        (obj?.heldReview && args.at <= obj.heldReview.reviewedAt)) return;
    if (obj?.canceledBeforeImport) {
      if (args.at >= obj.canceledBeforeImport.reviewedAt || (b.updatedAt ?? 0) > obj.canceledBeforeImport.canceledAt)
        await observeAfterCancellation(ctx, conn, obj, args.raw);
      return;
    }
    if (obj && (obj.checkedAt ?? 0) > args.at) return;
    // A later receipt can advance the revision in the same millisecond as
    // verification. It cannot make an older schedule read authoritative.
    if (obj?.transferThrough !== undefined && obj.checkedAt === args.at) return;
    const m = obj?.meetingId && (await ctx.db.get("meetings", obj.meetingId));
    const unresolved = obj && obj.applied !== obj.observed && obj.reviewedThrough !== obj.observed;
    let contact: SlotContact = "unchanged";
    if (m && obj) {
      if (
        m.tenantId !== args.tenantId ||
        m.calvanaBookingId !== b.id ||
        (m.calvanaEvidence?.updatedAt ?? 0) > args.at ||
        (obj.lastEventAt ?? 0) > args.at
      )
        return;
      // A round trip to the original host can arrive before the individual
      // transfers. A matching snapshot alone cannot retire that evidence.
      const prior = await transferCopy(ctx, obj);
      if (prior) return prior._id;
      contact = await slotContact(ctx, conn, m, b);
      if (!unresolved && sameSlot(m, b, contact)) {
        // Attendance can change without updating updated_at or firing an event.
        // A snapshot has no revision and can never advance this booking's cursor.
        if (
          m.calvanaEvidence?.attendance !== b.attendance ||
          m.calvanaEvidence?.outcome !== b.outcome?.status ||
          m.calvanaEvidence?.outcomeRecordedAt !== b.outcome?.recordedAt ||
          m.calvanaEvidence?.outcomeRecordedBy !== b.outcome?.recordedBy ||
          m.calvanaFree !== b.free ||
          m.calvanaConfirmed !== b.confirmation?.confirmed
        ) {
          await ctx.db.patch("meetings", m._id, evidence(b, args.at));
        }
        await retireMatchingCopy(ctx, obj, args.at);
        return;
      }
    } else if (
      b.status !== "scheduled" ||
      !conn.mappings.calendars.some((c) => c.calendarId === b.calendar?.id) ||
      (b.form && !conn.mappings.forms.some((f) => f.formId === b.form?.id))
    )
      return;
    const { binding, blocked } = await repairContext(ctx, conn, b, obj);
    if (blocked) return;
    const digest = await snapshotHash(b);
    const eventId = "snapshot:" + b.id + ":" + digest + ":" + binding;
    const found = await ctx.db
      .query("calvanaReceipts")
      .withIndex("by_tenantId_and_eventId", (q) => q.eq("tenantId", args.tenantId).eq("eventId", eventId))
      .first();
    if (found && (found.state === "pending" || found.state === "held")) {
      if (m && obj) await ctx.db.patch("calvanaObjects", obj._id, { driftReceiptId: found._id });
      return found._id;
    }
    if (found) return;
    if (obj?.driftReceiptId) {
      const superseded = await ctx.db.get("calvanaReceipts", obj.driftReceiptId);
      if (superseded?.tenantId === conn.tenantId && superseded.state === "held") {
        await ctx.db.patch("calvanaReceipts", superseded._id, {
          state: "ignored",
          reason: "Replaced by a newer review.",
        });
      }
    }
    const hostName = (id?: string) => conn.catalog.members.find((h) => h.id === id)?.name;
    const sameTime = !!m && m.status === "scheduled" &&
      sameSlot({ ...m, calvanaHostId: b.host?.id }, b, contact);
    let snapshotInvitation: string | undefined;
    const sameHostMove = contact !== "conflict" && m?.status === "scheduled" && b.status === "scheduled" &&
      b.host?.id === m.calvanaHostId && b.startAt !== m.scheduledAt;
    if (sameTime || sameHostMove) {
      // A scan can see a move or return to the original host before its receipt.
      // A malformed link must not stop the schedule scan or look like an
      // older proposal that predates full invitation fingerprints.
      try {
        snapshotInvitation = await sha256Hex(canonical(bookingFields(raw)));
      } catch {
        snapshotInvitation = "unsupported";
      }
    }
    const id = await ctx.db.insert("calvanaReceipts", {
      tenantId: args.tenantId,
      workspaceId: conn.workspaceId,
      subjectId: b.id,
      eventId,
      baseline: true,
      type: "booking.snapshot",
      snapshotHash: digest,
      snapshotInvitation,
      bindingHash: binding,
      ...(m ? { transferCheck: sameTime && b.host?.id !== m.calvanaHostId && outsidePool(conn, b) } : {}),
      proposalRosterAt: conn.rosterAt,
      revision: -1,
      occurredAt: b.bookedAt ?? args.at,
      receivedAt: args.at,
      state: "held",
      proposal: {
        requiresOwner: !!obj,
        fromId: m?._id,
        before: m?.scheduledAt,
        beforeHost: hostName(m?.calvanaHostId),
        after: b.startAt,
        afterHost: hostName(b.host?.id),
        calendar: conn.catalog.calendars.find((c) => c.id === b.calendar?.id)?.name,
        form: conn.catalog.forms.find((f) => f.id === b.form?.id)?.name,
        attendance: b.attendance,
        status: b.status,
      },
      reason: m
        ? "Calendar details differ. Replay events before accepting a correction."
        : originalImport,
    });
    if (obj) await ctx.db.patch("calvanaObjects", obj._id, { driftReceiptId: id, checkedAt: args.at });
    return id;
  },
});

// An operator can adopt a missing original after the event log expires. Re-read
// the booking on retry. Never infer moves, results or a provider revision.
const adoption = {
  id: v.id("calvanaReceipts"), raw: v.string(), generation: v.number(), importUpcoming: v.optional(v.boolean()),
};

export const adopt = internalMutation({
  args: adoption,
  handler: (ctx, args) => adoptSnapshot(ctx, args),
});

// The reviewed target can only come from the evidence checked in this same
// transaction. The ordinary worker has no argument for selecting a person.
export async function adoptSnapshot(ctx: MutationCtx, args: ObjectType<typeof adoption>, target?: ReviewedTarget) {
  const row = await ctx.db.get("calvanaReceipts", args.id);
  if (!row?.baseline || row.state !== "pending" || !row.reviewedBy) return;
  const conn = await getCalvana(ctx, row.tenantId);
  const user = await ctx.db.get("users", row.reviewedBy);
  const b = parseCalvanaBooking(JSON.parse(args.raw));
  const tenant = await ctx.db.get("tenants", row.tenantId);
  if (
    tenant?.status !== "active" ||
    !conn ||
    conn.generation !== args.generation ||
    conn.workspaceId !== row.workspaceId ||
    b.id !== row.subjectId ||
    !user?.isActive ||
    user.tenantId !== row.tenantId ||
    (user.role !== "tenant_master" && user.role !== "tenant_admin")
  )
    hold("Check booking import permissions.");
  const state = await objectState(ctx, conn.tenantId, b.id);
  if (await holdLinkedImport(ctx, row, state)) return;
  if (transferEvidence(row) || (state && await transferOutstanding(ctx, state))) {
    await ctx.db.patch("calvanaReceipts", row._id, { state: "held", reason: checkChange });
    return;
  }
  if (state?.linkedConflict || (state && await linkedHold(ctx, state))) {
    await ctx.db.patch("calvanaReceipts", row._id, {
      state: "held", reason: checkChange, reviewedBy: undefined, reviewedAt: undefined,
    });
    return;
  }
  if (b.status !== "cancelled" && b.calendar && conn.rosterPending?.calendarIds.includes(b.calendar.id)) return;
  if (row.proposalRosterAt !== conn.rosterAt) {
    await ctx.db.patch("calvanaReceipts", row._id, {
      state: "held", reviewedBy: undefined, reviewedAt: undefined,
      // Only untouched imports retain this reason when queued. Failed
      // fetches since then spent this approval's own retry allowance.
      ...(!state && row.reason === originalImport
        ? { reason: originalImport, attempts: 0 }
        : { reason: "The local history changed. Check bookings again before applying a repair." }),
    });
    return;
  }
  if (row.snapshotHash !== (await snapshotHash(b))) {
    await ctx.db.patch("calvanaReceipts", row._id, {
      state: "held",
      reason: "The booking changed. Refresh the booking history and review the new slot.",
    });
    return;
  }
  if (target && state) hold("The reviewed booking changed.");
  const { meeting, held, blocked, binding } = await repairContext(ctx, conn, b, state);
  if (state && meeting && sameSlot(meeting, b, await slotContact(ctx, conn, meeting, b)) && state.applied === state.observed) {
    await ctx.db.patch("calvanaReceipts", row._id, { state: "ignored", reason: undefined });
    if (state.driftReceiptId === row._id)
      await ctx.db.patch("calvanaObjects", state._id, { driftReceiptId: undefined });
    return;
  }
  if (
    blocked ||
    row.bindingHash !== binding ||
    (state &&
      (state.driftReceiptId !== row._id || !row.proposal?.requiresOwner || user.role !== "tenant_master"))
  ) {
    await ctx.db.patch("calvanaReceipts", row._id, {
      state: "held",
      reason: "The local history changed. Check bookings again before applying a repair.",
    });
    return;
  }
  const now = Date.now();
  let result;
  if (meeting && state) {
    // The snapshot verifies the endpoints of a change only. Preserve the
    // original slot and never reconstruct unobserved intermediate moves.
    const moved =
      b.startAt !== meeting.scheduledAt ||
      b.endAt !== meeting.scheduledAt + meeting.durationMinutes * 60_000;
    const transfer = b.host?.id !== meeting.calvanaHostId;
    if (
      (b.status === "cancelled" && (moved || transfer)) ||
      !meeting.calvanaHostId ||
      !["canceled", "scheduled"].includes(meeting.status)
    ) {
      hold("Review this call's result or intervening moves.");
    }
    const type =
      b.status === "cancelled"
        ? "booking.cancelled"
        : meeting.status === "canceled"
          ? "booking.restored"
          : moved
            ? "booking.rescheduled"
            : transfer
              ? "booking.host_changed"
              : "booking.updated";
    result = await applySlot(
      ctx,
      conn,
      state,
      row,
      {
        type,
        booking: b,
        timestamp: now,
        previous: {
          startAt: meeting.scheduledAt,
          endAt: meeting.scheduledAt + meeting.durationMinutes * 60_000,
          host: { id: meeting.calvanaHostId },
          status: meeting.status === "canceled" ? "cancelled" : "scheduled",
        },
      },
    );
  } else {
    if (b.status !== "scheduled") hold("Only a scheduled appointment can be imported.");
    // A generic Retry only approved the slot. A person found during the
    // reread needs the same explicit deal decision as a fresh comparison.
    // Changing providers or passing the start time while the worker waits
    // cannot turn slot approval into consent to update an existing person.
    if (!state && !target && !args.importUpcoming &&
        b.startAt && b.startAt > (row.reviewedAt ?? now) && b.bookedAt &&
        await outsideInitialWindow(ctx, conn, b.bookedAt)) {
      const route = conn.mappings?.forms.find((f) => f.formId === b.form?.id);
      const { identity } = await bookingInputs(ctx, conn, b, route);
      if ((await inspectBookingIdentity(ctx, identity)).match) {
        await ctx.db.patch("calvanaReceipts", row._id, { state: "held", reason: reviewPerson });
        return;
      }
    }
    result = await book(ctx, conn, row, b, undefined, undefined, args.importUpcoming, target);
  }
  const applied = {
    meetingId: result.meetingId,
    leadId: result.leadId,
    prospectId: b.prospect?.id,
    formId: b.form?.id,
    checkedAt: now,
    baselineAt: now,
  };
  if (state) {
    await ctx.db.patch("calvanaObjects", state._id, {
      ...applied,
      driftReceiptId: undefined,
      reviewedThrough: state.observed,
    });
    for (const prior of held) {
      await ctx.db.patch("calvanaReceipts", prior._id, {
        state: "ignored",
        coveredBy: row._id,
        body: undefined,
      });
    }
  } else {
    await ctx.db.insert("calvanaObjects", {
      tenantId: conn.tenantId,
      workspaceId: conn.workspaceId,
      subjectId: b.id,
      applied: -1,
      observed: -1,
      ...applied,
    });
  }
  await ctx.db.patch("calvanaReceipts", row._id, { state: "applied", reason: undefined, meetingId: result.meetingId });
}

export async function pullPage(ctx: ActionCtx, c: Connection, which: "events" | "snapshot" | "scan") {
  const at = Date.now();
  const events = which === "events";
  const scan = which === "scan";
  const from = events
    ? (c.syncSince ?? c.connectedAt - 1)
    : scan
      ? (c.scanFrom ?? at - 14 * day)
      : (c.snapshotSince ?? c.connectedAt - 5 * minute);
  const previous = events ? c.syncCursor : scan ? c.scanCursor : c.snapshotCursor;
  const args = {
    tenantId: c.tenantId,
    generation: c.generation,
    checkedAt: c.checkedAt,
    which,
    from,
    at,
    previous,
  };
  try {
    const since = new Date(from).toISOString();
    const result = page.parse(
      await request(ctx, c, events ? "/events" : "/bookings", {
        query: {
          cursor: previous,
          limit: 50,
          ...(events
            ? { created_after: since }
            : scan
              ? { start_after: since, sort: "start_at" }
              : { updated_after: since, sort: "updated_at" }),
        },
      }),
    );
    for (const item of result.data) {
      const raw = JSON.stringify(item);
      if (events) await ingest(ctx, c, raw, true);
      else
        await ctx.runMutation(internal.calvana.sync.observe, {
          tenantId: c.tenantId,
          generation: c.generation,
          raw,
          at,
        });
    }
    if (result.has_more && (!result.next_cursor || result.next_cursor === previous))
      throw new Error("Bad cursor");
    await ctx.runMutation(internal.calvana.sync.checkpoint, {
      ...args,
      next: result.next_cursor ?? undefined,
      more: result.has_more,
    });
    return result.has_more;
  } catch (error) {
    await ctx.runMutation(internal.calvana.sync.checkpoint, {
      ...args,
      more: false,
      error: error instanceof CalvanaError ? error.code : "sync_failed",
    });
    return true;
  }
}

export const pull = internalAction({
  args: { tenantId },
  handler: async (ctx, args): Promise<void> => {
    const c = await ctx.runQuery(internal.calvana.connections.current, args);
    if (!c || !c.verifiedAt || c.error === "insufficient_scope") return;
    if ((await pullPage(ctx, c, "events")) || !c.mappings) return;
    if (await pullPage(ctx, c, "snapshot")) return;
    if (c.scanFrom !== undefined || !c.lastScanAt || Date.now() - c.lastScanAt > 60 * minute) {
      await pullPage(ctx, c, "scan");
    }
  },
});

export const reconcile = mutation({
  args: { days: v.union(v.literal(7), v.literal(30), v.literal(90)) },
  handler: async (ctx, { days }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const conn = await getCalvana(ctx, tenant._id);
    if (!conn?.approvedAt || tenant.status !== "active")
      throw new ConvexError("Complete the booking setup first.");
    await ctx.db.patch("calvanaConnections", conn._id, {
      scanFrom: Date.now() - days * day,
      scanCursor: undefined,
    });
    await ctx.scheduler.runAfter(0, internal.calvana.sync.pull, { tenantId: tenant._id });
  },
});
