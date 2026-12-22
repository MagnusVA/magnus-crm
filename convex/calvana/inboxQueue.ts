import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { uncertainRoster } from "./rosterHistory";
import { contactReview } from "./contactAnswers";
import { query, type QueryCtx } from "../_generated/server";
import { getCalvana, requireBookingAdmin } from "../lib/bookingProvider";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { WAITING_FOR_EARLIER_BOOKING } from "../pipeline/holdOrder";
import { checkChange, reviewOnly } from "./cancellation";
import { transferEvidence } from "./transferProtection";

type Receipt = Doc<"calvanaReceipts">;
type Tenant = Id<"tenants">;
export const historyAge = 24 * 60 * 60_000;
export const originalImport = "Untracked call. Retry to verify and import the current booking without sending invitations.";
export const reviewPerson = "Check this booking against the existing person before importing.";
export const checkLinkedCall = "A call is already linked. Use Check booking to compare this earlier import proposal.";

// An original import is a proposal to create a call. Once a live event links
// the call, ordinary Retry and Skip can no longer resolve that proposal.
// Proving how the two relate is a separate, stricter check.
function proposedImport(row: Receipt) {
  return row.type === "booking.snapshot" && !!row.baseline && row.revision === -1 &&
    row.proposal?.requiresOwner === false && !row.proposal.fromId && !row.meetingId &&
    !row.waitingFor && !row.identityKey && !row.coveredBy;
}

export function linkedImport(row: Receipt, obj: Doc<"calvanaObjects"> | null) {
  return !!(proposedImport(row) && obj?.meetingId && obj.baselineAt === undefined &&
    obj.tenantId === row.tenantId && obj.workspaceId === row.workspaceId && obj.subjectId === row.subjectId);
}

function tracking(ctx: QueryCtx, row: Receipt) {
  return ctx.db.query("calvanaObjects").withIndex("by_tenantId_and_subjectId", q =>
    q.eq("tenantId", row.tenantId).eq("subjectId", row.subjectId)).unique();
}

const attention = ["events", "owner", "recent", "reviewed", "unknown", "incomplete", "waiting"] as const;
type Group = (typeof attention)[number] | "history";
const group = v.union(...[...attention, "history" as const].map((key) => v.literal(key)));

// Only observe() creates baselines. It sets requiresOwner from the provider
// object *even when no meeting exists*. A failed adoption keeps reviewedAt.
// Keep each range independent so a backlog in one cannot starve another.
function receipts(ctx: QueryCtx, tenantId: Tenant, key: Group, cutoff: number) {
  return ctx.db.query("calvanaReceipts").withIndex("by_inbox", (q) => {
    const held = q.eq("tenantId", tenantId).eq("state", "held");
    if (key === "waiting") return held.gt("waitingFor", undefined);
    const free = held.eq("waitingFor", undefined);
    if (key === "events") return free.lt("baseline", true);
    const snapshots = free.eq("baseline", true);
    if (key === "owner") return snapshots.eq("proposal.requiresOwner", true);
    if (key === "incomplete") return snapshots.eq("proposal.requiresOwner", undefined);
    const optional = snapshots.eq("proposal.requiresOwner", false);
    if (key === "reviewed") return optional.gt("reviewedAt", undefined);
    const original = optional.eq("reviewedAt", undefined);
    if (key === "unknown") return original.lte("proposal.after", 0);
    if (key === "recent") return original.gte("proposal.after", cutoff);
    return original.gt("proposal.after", 0).lt("proposal.after", cutoff);
  });
}

function commands(ctx: QueryCtx, tenantId: Tenant, state: "sending" | "uncertain", before?: number) {
  return ctx.db.query("bookingCommands").withIndex("by_tenantId_and_provider_and_state_and_updatedAt", (q) => {
    const scoped = q.eq("tenantId", tenantId).eq("provider", "calvana").eq("state", state);
    return before === undefined ? scoped : scoped.lte("updatedAt", before);
  });
}

function cancellations(ctx: QueryCtx, tenantId: Tenant) {
  return ctx.db.query("calvanaObjects").withIndex("by_tenantId_and_cancellationReviewId", (q) =>
    q.eq("tenantId", tenantId).gt("cancellationReviewId", undefined),
  );
}

function cancellationRow(row: Doc<"calvanaObjects">) {
  return row.meetingId && row.cancellationReviewId
    ? [{ id: row.cancellationReviewId, meetingId: row.meetingId, at: row.lastEventAt }] : [];
}

function requestRow(row: Doc<"bookingCommands">) {
  return {
    id: row._id, at: row.createdAt, updatedAt: row.updatedAt, operation: row.operation,
    state: row.state, start: row.start, bookingId: row.providerBookingId,
  };
}

function reviewRow(
  row: Receipt, owner: boolean, contact: Awaited<ReturnType<typeof contactReview>>,
  checkOnly = !!row.protectedDelivery, linked = false,
) {
  checkOnly ||= linked || transferEvidence(row);
  const rosterReview = row.reason === uncertainRoster;
  return {
    id: row._id, type: row.type, subjectId: row.subjectId, receivedAt: row.receivedAt,
    waitingFor: row.waitingFor, proposal: row.proposal, proposalRosterAt: row.proposalRosterAt, snapshot: !!row.baseline,
    checkOnly: checkOnly || rosterReview, canSkipRoster: rosterReview && !checkOnly,
    contactReview: contact,
    mayReview: !checkOnly && !rosterReview && !contact && (!row.proposal?.requiresOwner || owner),
    reason: row.protectedDelivery ? checkChange : linked ? checkLinkedCall : row.reason === WAITING_FOR_EARLIER_BOOKING
      ? "Waiting for an earlier booking for the same person. This will retry automatically."
      : row.reason,
  };
}

async function represented(ctx: QueryCtx, row: Receipt) {
  if (!row.waitingFor) return false;
  const parent = await ctx.db.get("bookingCommands", row.waitingFor);
  return parent?.tenantId === row.tenantId && parent.provider === "calvana" &&
    (parent.state === "sending" || parent.state === "uncertain");
}

export async function inboxSummary(ctx: QueryCtx, tenantId: Tenant, owner: boolean) {
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  const cutoff = minute - historyAge;
  const stalledBefore = minute - 300_000;
  const [history, uncertain, sending, decisions, latestStall] = await Promise.all([
    readLiveQueryRows(receipts(ctx, tenantId, "history", cutoff).order("desc"), 50),
    readLiveQueryRows(commands(ctx, tenantId, "uncertain"), 20),
    readLiveQueryRows(commands(ctx, tenantId, "sending", stalledBefore), 20),
    readLiveQueryRows(cancellations(ctx, tenantId), 25),
    commands(ctx, tenantId, "sending", stalledBefore).order("desc").first(),
  ]);
  // Preserve a small preview for existing clients. Sealed event bodies count
  // towards the transaction budget even though they never reach the browser.
  const budget = createLiveReadState();
  const held: ReturnType<typeof reviewRow>[] = [];
  for (const key of attention) {
    const remaining = key === "waiting" ? 50 : 8 - held.length;
    const slice = await readLiveQueryRows(receipts(ctx, tenantId, key, cutoff), remaining, budget, 2 << 20);
    for (const row of slice.rows) {
      if (await represented(ctx, row)) continue;
      if (held.length >= 8) {
        budget.capped = true;
        break;
      }
      const linked = proposedImport(row) && linkedImport(row, await tracking(ctx, row));
      held.push(reviewRow(row, owner, await contactReview(ctx, row), !!row.protectedDelivery, linked));
    }
    if (budget.capped) break;
  }
  const requests = [...uncertain.rows, ...sending.rows].map(requestRow);
  const reviews = decisions.rows.flatMap(cancellationRow);
  return {
    // Stable pagination bound until another command actually stalls.
    cutoff, stalledBefore: latestStall?.updatedAt ?? 0, requests, cancellations: reviews, held, hasMoreHeld: budget.capped,
    historyCount: history.rows.length, moreHistory: history.capped, latestHistoryAt: history.rows[0]?.proposal?.after,
    attentionCount: held.length + reviews.length + requests.length,
    moreAttention: budget.capped || uncertain.capped || sending.capped || decisions.capped,
  };
}

export function optionalImport(row: Receipt, cutoff: number, individual = false) {
  // A generic retry from an old tab may have discovered the person first.
  // Preserve that review trail. Only a new, individual approval may use it.
  const handedOff = individual && row.reason === reviewPerson && !!row.reviewedBy && row.reviewedAt !== undefined;
  const untouched = row.reason === originalImport && !row.reviewedBy && row.reviewedAt === undefined && !row.attempts;
  const p = row.proposal;
  return row.state === "held" && row.baseline && row.type === "booking.snapshot" &&
    row.revision === -1 && (handedOff || untouched) &&
    !!row.snapshotHash && !!row.bindingHash &&
    !row.body && !row.identityKey && !row.waitingFor && !row.meetingId && !row.coveredBy &&
    p?.requiresOwner === false &&
    !p.fromId && p.status === "scheduled" && p.after !== undefined && p.after > 0 && p.after < cutoff;
}

// A signed event can arrive while a snapshot is still in the Inbox. Checking
// the original proposal alone cannot establish that the call remains unlinked.
export async function hasRelatedWork(ctx: QueryCtx, row: Receipt) {
  const { tenantId, subjectId } = row;
  const event = (state: "pending" | "held") => ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", subjectId).eq("state", state).gte("revision", 0),
    ).first();
  return !!(
    await ctx.db.query("calvanaObjects").withIndex("by_tenantId_and_subjectId", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", subjectId)).first() ||
    await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("calvanaBookingId", subjectId)).first() ||
    await ctx.db.query("bookingCommands").withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("providerBookingId", subjectId)).first() ||
    await event("pending") || await event("held")
  );
}

export async function outstandingCreate(ctx: QueryCtx, tenantId: Tenant) {
  for (const state of ["sending", "uncertain"] as const) {
    const { rows, capped } = await readLiveQueryRows(commands(ctx, tenantId, state), 50);
    if (capped || rows.some((row) => row.operation === "create" && !row.providerBookingId)) return true;
  }
  return false;
}

const pageBounds = { maximumRowsRead: 10, maximumBytesRead: 4 << 20 };

export const list = query({
  args: { group, cutoff: v.number(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const owner = (await ctx.db.get("users", userId))?.role === "tenant_master";
    const history = args.group === "history";
    const page = await receipts(ctx, tenant._id, args.group, args.cutoff)
      .order(history ? "desc" : "asc").paginate({ ...args.paginationOpts, ...pageBounds });
    const conn = history || page.page.some((r) => r.subjectId.startsWith("bkg_")) ? await getCalvana(ctx, tenant._id) : null;
    const blocked = history && await outstandingCreate(ctx, tenant._id);
    const rows = await Promise.all(page.page.map(async (row) => {
      if (await represented(ctx, row)) return null;
      const related = history && await hasRelatedWork(ctx, row);
      const obj = row.subjectId.startsWith("bkg_") ? await tracking(ctx, row) : null;
      const linked = linkedImport(row, obj);
      const checkOnly = linked || !!row.protectedDelivery || (!!conn && !!obj && await reviewOnly(ctx, conn, obj));
      return {
        ...reviewRow(row, owner, await contactReview(ctx, row), checkOnly, linked), related, blocked,
        canDismiss: history && !blocked && !related && !checkOnly && conn?.workspaceId === row.workspaceId &&
          !!optionalImport(row, Date.now() - historyAge),
      };
    }));
    return { ...page, page: rows.filter((row) => row !== null) };
  },
});

export const requests = query({
  args: { state: v.union(v.literal("uncertain"), v.literal("sending")), stalledBefore: v.number(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { state, stalledBefore, paginationOpts }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const page = await commands(ctx, tenant._id, state, state === "sending" ? stalledBefore : undefined)
      .paginate({ ...paginationOpts, ...pageBounds });
    return { ...page, page: page.page.map(requestRow) };
  },
});

export const matches = query({
  args: { id: v.id("bookingCommands"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { id, paginationOpts }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const command = await ctx.db.get("bookingCommands", id);
    const conn = await getCalvana(ctx, tenant._id);
    if (!conn || command?.tenantId !== tenant._id || command.provider !== "calvana" ||
        command.operation !== "create" || !["uncertain", "sending"].includes(command.state))
      return { page: [], isDone: true, continueCursor: "" };
    const page = await ctx.db.query("calvanaReceipts").withIndex("by_waitingFor", (q) => q.eq("waitingFor", id))
      .paginate({ ...paginationOpts, ...pageBounds });
    return { ...page, page: page.page.flatMap((row) =>
      row.tenantId === tenant._id && row.workspaceId === conn.workspaceId && row.state === "held" && row.type === "booking.created"
        ? [reviewRow(row, false, undefined)] : []) };
  },
});

export const cancellationPage = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const page = await cancellations(ctx, tenant._id).paginate({ ...paginationOpts, ...pageBounds });
    return { ...page, page: page.page.flatMap(cancellationRow) };
  },
});
