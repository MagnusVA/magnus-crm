import { v, type ObjectType } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { env, internalAction, internalMutation, type QueryCtx } from "../_generated/server";
import { attributionsForMeeting } from "../lib/attribution/dealAttributions";
import { getCalvana } from "../lib/bookingProvider";
import { applySlot } from "./apply";
import { canonical, linkedHold } from "./cancellation";
import { approved } from "./catalog";
import { objectState, recordApplied } from "./inbox";
import { hasRoom } from "./linkedReview";
import { moveCandidate, readTransferHistory, transferProof, transferState, verifiedTransfers } from "./transferHistory";
import { finishMove } from "./transferMoves";
import { transferEvidence } from "./transferProtection";

const scope = { tenantId: v.id("tenants"), connectionId: v.id("calvanaConnections"), generation: v.number() };
const candidate = { ...scope, id: v.id("calvanaReceipts") };
const leaseMs = 45_000;
const maxAttempts = 3;

async function connection(ctx: QueryCtx, args: ObjectType<typeof scope>) {
  if (env.CALVANA_TRANSFER_RECOVERY_DISABLED === "1") return;
  const conn = await getCalvana(ctx, args.tenantId);
  if (conn && conn._id === args.connectionId && conn.generation === args.generation && approved(conn) &&
      (await ctx.db.get("tenants", args.tenantId))?.status === "active") return conn;
}

async function eligible(ctx: QueryCtx, conn: Doc<"calvanaConnections">, row: Doc<"calvanaReceipts">) {
  if (row.tenantId !== conn.tenantId || row.workspaceId !== conn.workspaceId ||
      (row.state !== "held" && row.state !== "pending") ||
      row.baseline || !row.body || row.reviewedBy || row.protectedDelivery) return false;
  if (moveCandidate(row)) return env.CALVANA_TRANSFER_IMPORTS_DISABLED !== "1";
  if (row.type !== "booking.host_changed") return false;
  if (transferEvidence(row)) return true;
  // An ordinary in-pool transfer can wait behind an imported video update.
  if (row.state !== "pending" || env.CALVANA_TRANSFER_IMPORTS_DISABLED === "1") return false;
  const obj = await objectState(ctx, conn.tenantId, row.subjectId);
  return !!obj && obj.workspaceId === conn.workspaceId && await linkedHold(ctx, obj);
}

// One finite page per state and tick. Walk past old holds even when the
// first page is entirely ineligible or every receipt has the same timestamp.
export const sweep = internalMutation({
  args: { ...scope, state: v.union(v.literal("held"), v.literal("pending"), v.literal("moves")) },
  handler: async (ctx, args) => {
    const conn = await connection(ctx, args);
    if (!conn) return;
    const { state, ...worker } = args;
    const moves = state === "moves";
    if (moves && env.CALVANA_TRANSFER_IMPORTS_DISABLED === "1") return;
    const key = moves ? "heldMoveScan" : state === "held" ? "heldTransferScan" : "pendingTransferScan";
    const saved = conn[key];
    const progress = saved?.generation === conn.generation ? saved : undefined;
    const cutoff = progress?.cutoff ?? Date.now();
    const batch = await ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_type_and_receivedAt", (q) => q.eq("tenantId", args.tenantId)
        .eq("state", moves ? "held" : state).eq("type", moves ? "booking.rescheduled" : "booking.host_changed")
        .lte("receivedAt", cutoff))
      .paginate({ cursor: progress?.cursor ?? null, numItems: 6, maximumBytesRead: 1536 * 1024 });
    const seen = new Set<string>();
    for (const row of batch.page) {
      if (seen.has(row.subjectId) || !await eligible(ctx, conn, row)) continue;
      await ctx.scheduler.runAfter(seen.size * 4_000, internal.calvana.transferRecovery.recover,
        { ...worker, id: row._id });
      seen.add(row.subjectId);
    }
    if (saved || !batch.isDone) await ctx.db.patch("calvanaConnections", conn._id, {
      [key]: batch.isDone ? undefined : { generation: conn.generation, cutoff, cursor: batch.continueCursor },
    });
  },
});

export const claim = internalMutation({
  args: candidate,
  handler: async (ctx, args) => {
    const conn = await connection(ctx, args);
    if (!conn) return;
    const row = await ctx.db.get("calvanaReceipts", args.id);
    if (!row || !await eligible(ctx, conn, row)) return;
    const state = await transferState(ctx, conn, row.subjectId);
    if (!state || !state.queue.some((item) => item._id === row._id)) return;
    const { obj, stamp } = state;
    const prior = obj.transferAttempt;
    const now = Date.now();
    if (prior && prior.deadline > now) return;
    const count = prior?.stamp === stamp ? prior.count + 1 : 1;
    if (count > maxAttempts) return;
    const deadline = now + leaseMs;
    await ctx.db.patch("calvanaObjects", obj._id, {
      transferAttempt: { stamp, count, deadline, receipt: row._id },
    });
    return { conn, subjectId: row.subjectId, stamp, deadline,
      applied: state.imported?.through.revision ?? obj.applied, bounds: state.imported?.bounds,
      reviewedThrough: state.through, move: state.move, deletion: state.deletion };
  },
});

// An unavailable or incomplete history consumes this attempt. A later tick
// can retry after the lease, without reopening any receipt or admin decision.
export const recover = internalAction({
  args: candidate,
  handler: async (ctx, args): Promise<void> => {
    const work = internal.calvana.transferRecovery;
    const job = await ctx.runMutation(work.claim, args);
    if (!job) return;
    const { conn, subjectId, stamp, deadline, applied, reviewedThrough } = job;
    const proof = await readTransferHistory(ctx, conn, subjectId, applied, deadline,
      reviewedThrough, job.bounds, job.move, job.deletion);
    if (proof && Date.now() < deadline)
      await ctx.runMutation(work.finish, { ...args, subjectId, stamp, deadline, proof });
  },
});

// Commit the entire chain with its receipts and projections, or none of it.
// Throw after the first write so even a late invariant failure rolls back.
function abort(): never {
  throw new Error("Calvana transfer verification changed during application.");
}

export const finish = internalMutation({
  args: { ...candidate, subjectId: v.string(), stamp: v.string(), deadline: v.number(), proof: transferProof },
  handler: async (ctx, args) => {
    const conn = await connection(ctx, args);
    if (!conn || Date.now() >= args.deadline) return;
    const { subjectId, stamp, proof, tenantId } = args;
    const obj = await objectState(ctx, tenantId, subjectId);
    const lease = obj?.transferAttempt;
    if (!lease || lease.receipt !== args.id || lease.deadline !== args.deadline || lease.stamp !== stamp) return;
    const verified = await verifiedTransfers(ctx, conn, subjectId, stamp, proof);
    if (!verified || !await hasRoom(ctx)) return;
    const { state, legs, booked, covered, obsolete, prefix, replacement } = verified;
    if (replacement) {
      if (replacement.row._id !== args.id || prefix.length || legs.length) return;
      return await finishMove(ctx, conn, state, replacement, !!covered);
    }
    if (!legs.some(({ row }) => row._id === args.id)) return;
    const { meeting, deal, lead, credits, copy, anchor } = state;
    const audit = { stamp, anchor: anchor._id, verifiedAt: Date.now() };
    let updatedAt = meeting.calvanaEvidence!.updatedAt;
    let confirmed = meeting.calvanaConfirmed;
    for (const { row, delivery, confirmation } of prefix) {
      if (!state.imported || row.state === "applied" || !await hasRoom(ctx)) abort();
      const source = state.imported.copy;
      if (confirmation) {
        const applied = await applySlot(ctx, conn, state.obj, row, confirmation);
        if (applied.meetingId !== meeting._id || applied.leadId !== lead._id || applied.ignored) abort();
        await recordApplied(ctx, state.obj, row, applied);
        updatedAt = Math.max(updatedAt, row.receivedAt);
        confirmed = true;
      }
      await ctx.db.patch("calvanaReceipts", row._id, {
        state: confirmation ? "applied" : "ignored", body: undefined, reason: undefined,
        coveredBy: confirmation ? undefined : source._id,
        transferAudit: { ...audit, anchor: source._id, priorState: row.state },
        protectedDelivery: { kind: "transfer", providerId: row.eventId, revision: row.revision, digest: delivery },
      });
    }
    for (const { row, event, from, to, delivery } of legs) {
      if (!await hasRoom(ctx)) abort();
      const applied = await applySlot(ctx, conn, state.obj, row, event, undefined, false, undefined,
        { from, to, booked, elapsed: proof.elapsed });
      if (applied.meetingId !== meeting._id || applied.leadId !== lead._id || applied.ignored) abort();
      await recordApplied(ctx, state.obj, row, applied);
      if (row.state !== "held" && row.state !== "pending") abort();
      await ctx.db.patch("calvanaReceipts", row._id, {
        reason: undefined, transferCheck: undefined,
        transferAudit: { ...audit, priorState: row.state },
        protectedDelivery: { kind: "transfer", providerId: row.eventId, revision: row.revision, digest: delivery },
      });
      updatedAt = Math.max(updatedAt, row.receivedAt);
    }
    if (copy) {
      if (!covered && !obsolete) abort();
      await ctx.db.patch("calvanaReceipts", copy._id, {
        state: "ignored", body: undefined, transferCheck: undefined, coveredBy: covered?._id,
        transferAudit: { ...audit, priorState: "held" },
        reason: obsolete ? "The verified current assignment superseded this earlier schedule copy." :
          "Verified against the matching Calvana host change.",
      });
    }
    const last = legs.at(-1)!;
    await ctx.db.patch("calvanaObjects", state.obj._id, {
      transferAttempt: undefined, transferReceiptId: undefined, driftReceiptId: undefined,
      transferThrough: last.row.revision,
    });
    const cursor = await ctx.db.get("calvanaObjects", state.obj._id);
    const expected = {
      ...meeting, calvanaConfirmed: confirmed, assignedCloserId: last.to, calvanaHostId: last.event.booking.host!.id,
      reassignedFromCloserId: booked,
      calvanaEvidence: { ...meeting.calvanaEvidence, updatedAt, ...(proof.elapsed ? { attendance: "unknown" } : {}) },
    };
    if (!cursor || cursor.applied !== last.row.revision || cursor.observed !== cursor.applied ||
        cursor.meetingId !== meeting._id || cursor.leadId !== lead._id ||
        canonical(await ctx.db.get("meetings", meeting._id)) !== canonical(expected) ||
        canonical(await ctx.db.get("opportunities", deal._id)) !== canonical(deal) ||
        canonical(await ctx.db.get("leads", lead._id)) !== canonical(lead) ||
        canonical(await attributionsForMeeting(ctx, tenantId, meeting._id)) !== canonical(credits) ||
        !await hasRoom(ctx)) abort();
  },
});
