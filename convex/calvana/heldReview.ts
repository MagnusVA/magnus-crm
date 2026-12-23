import { ConvexError, v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { action, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "../_generated/server";
import { attributionsForMeeting, bookingCloserOf } from "../lib/attribution/dealAttributions";
import { requireIdentity } from "../requireIdentity";
import { applySlot } from "./apply";
import { recordReviewedCancellation } from "./bookingCheck";
import { bookingFields, canonical, terminalDigests } from "./cancellation";
import {
  historyProof, readHeldHistory, requireReview, ReviewIssue, type HistoryProof, type HistorySource,
} from "./heldHistory";
import { evaluate, reviewSource, stale, subject, type Plan } from "./heldLocal";
import { recordApplied, resumeQueue } from "./inbox";
import { objectState } from "./objects";
import { scope } from "./upcoming";

const item = { bookingId: v.string(), receiptId: v.optional(v.id("calvanaReceipts")) };
type Item = Infer<typeof subject>;
const consent = { key: v.string(), expiresAt: v.number() };
type Scope = Awaited<ReturnType<typeof scope>>;
type Confirmed = { applied: true; meetingId?: Id<"meetings"> };
type Problem = { issue: string };
type Preflight = { source: HistorySource } | Confirmed | Problem;
type Checked = { plan: Plan } | Problem;
type Result = Confirmed | { applied: false; issue: string };
const issue = (error: unknown) => ({
  issue: error instanceof ReviewIssue ? error.message : "Magnus couldn’t verify all the saved changes. Check the booking again.",
});

async function completed(ctx: QueryCtx, s: Scope, item: Item, key?: string): Promise<Confirmed | undefined> {
  if (!key) return;
  const object = await objectState(ctx, s.conn.tenantId, item.bookingId);
  if (!object || object.workspaceId !== s.conn.workspaceId) return;
  const cancellation = object.canceledBeforeImport;
  if (cancellation && cancellation.evidence === key && cancellation.reviewedBy === s.actor.userId &&
      cancellation.receipts[0] === item.receiptId) return { applied: true };
  const audit = object.heldReview;
  if (audit && audit.key === key && audit.reviewedBy === s.actor.userId &&
      (audit.kind === "transfer" ? !item.receiptId : audit.receiptId === item.receiptId)) {
    const row = await ctx.db.get("calvanaReceipts", audit.receiptId);
    if (row?.tenantId === s.conn.tenantId && row.subjectId === item.bookingId &&
        row.workspaceId === s.conn.workspaceId && row.meetingId)
      return { applied: true, meetingId: row.meetingId };
  }
}

export const source = internalQuery({
  args: { ...item, key: v.optional(v.string()), expiresAt: v.optional(v.number()) },
  handler: async (ctx, { key, expiresAt, ...request }): Promise<Preflight> => {
    const s = await scope(ctx);
    const prior = await completed(ctx, s, request, key);
    if (prior) return prior;
    if (key && (!expiresAt || expiresAt <= Date.now() || expiresAt > Date.now() + 120_000)) return { issue: stale };
    try {
      return { source: await reviewSource(ctx, s, request) };
    } catch (error) {
      return issue(error);
    }
  },
});

export const preview = internalQuery({
  args: { item: subject, proof: historyProof, expiresAt: v.number() },
  handler: async (ctx, { item, proof, expiresAt }): Promise<Checked> => {
    const s = await scope(ctx);
    try {
      return { plan: (await evaluate(ctx, s, item, proof, expiresAt)).plan };
    } catch (error) {
      return issue(error);
    }
  },
});

type Decision = Awaited<ReturnType<typeof evaluate>>;

async function settleForm(
  ctx: MutationCtx, decision: Decision, proof: HistoryProof, reviewedBy: Id<"users">, reviewedAt: number,
) {
  const { form, source, held } = decision.state;
  if (!form) return;
  for (const [i, row] of source.submission.entries()) {
    const consumed = row.revision > form.applied;
    if (consumed) {
      requireReview(decision.kind === "person" && (row.state === "held" || row.state === "pending"), stale);
      await recordApplied(ctx, form, row, { ignored: true });
    }
    // Protect the exact history used for the decision, including earlier
    // applied partials. Never keep their raw answers in the audit.
    await ctx.db.patch("calvanaReceipts", row._id, {
      ...(consumed && { reviewedAt, reviewedBy, reason: undefined, coveredBy: held._id }),
      protectedDelivery: { kind: "reviewed", providerId: row.eventId, revision: row.revision, digest: proof.submission[i] },
    });
  }
  if (decision.kind === "setter") {
    // The final form's prospect was already applied, but its lead pointer
    // may still describe the setter's earlier partial. Keep that association
    // only in the audit. Do not create a touch or edit either person's notes.
    await ctx.db.patch("calvanaObjects", form._id, {
      leadId: undefined, recoveryAt: undefined,
    });
    return;
  }
  requireReview(decision.kind === "person", stale);
  const b = decision.events[0].event.booking;
  await ctx.db.patch("calvanaObjects", form._id, {
    progress: "booked", recoveryAt: undefined, formId: b.form!.id, routedCalendarId: b.calendar!.id,
    prospectId: b.prospect!.id, bookingId: b.id,
  });
}

async function applyReview(
  ctx: MutationCtx, s: Scope, decision: Decision, proof: HistoryProof,
): Promise<Confirmed> {
  const { kind, events, plan } = decision;
  const { object, held, source, pivot } = decision.state;
  const { conn, actor: { userId: reviewedBy, tenantId } } = s;
  if (kind === "cancel") {
    const terminal = await terminalDigests(bookingFields(events.at(-1)!.fields));
    await recordReviewedCancellation(ctx, {
      tracking: object, events: events.map(({ row, delivery }) => ({ row, digest: delivery })),
      terminal, canceledAt: decision.canceledAt,
    }, reviewedBy, plan.key);
    await resumeQueue(ctx, held);
    return { applied: true };
  }
  const { target, transfer, existing } = decision;
  const reviewedAt = Date.now();
  await settleForm(ctx, decision, proof, reviewedBy, reviewedAt);
  // Earlier applied deliveries have already lost their bodies. Pin their
  // verified log digests before protecting the remainder of the invitation.
  for (const [i, row] of source.booking.slice(0, pivot).entries()) {
    await ctx.db.patch("calvanaReceipts", row._id, {
      protectedDelivery: { kind: "reviewed", providerId: row.eventId, revision: row.revision, digest: proof.booking[i] },
    });
  }
  let cursor = object;
  let transferThrough: number | undefined;
  for (const { row, event, delivery } of events) {
    const changedHost = event.type === "booking.host_changed";
    requireReview(row.state === "held" || row.state === "pending", stale);
    const applied = await applySlot(ctx, conn, cursor, row, event, undefined, false,
      event.type === "booking.created" ? target?.target : undefined, changedHost ? transfer : undefined);
    requireReview(applied.meetingId && applied.leadId && !applied.ignored &&
      (!cursor.meetingId || cursor.meetingId === applied.meetingId) &&
      (!cursor.leadId || cursor.leadId === applied.leadId), stale);
    await recordApplied(ctx, cursor, row, applied);
    if (changedHost) transferThrough = row.revision;
    await ctx.db.patch("calvanaReceipts", row._id, {
      reason: undefined, reviewedAt, reviewedBy, transferCheck: undefined,
      ...(changedHost && { transferAudit: {
        verifiedAt: reviewedAt, anchor: source.booking[Math.max(0, pivot - 1)]._id, stamp: plan.key, priorState: row.state,
      } }),
      protectedDelivery: { kind: changedHost ? "transfer" : "reviewed", providerId: row.eventId, revision: row.revision, digest: delivery },
    });
    cursor = (await ctx.db.get("calvanaObjects", object._id))!;
  }
  requireReview(cursor.meetingId && cursor.leadId && cursor.applied === object.observed, stale);
  const meeting = await ctx.db.get("meetings", cursor.meetingId);
  requireReview(meeting?.tenantId === tenantId && meeting.calvanaBookingId === object.subjectId &&
    meeting.status === "scheduled" && meeting.scheduledAt === plan.at &&
    meeting.assignedCloserId === (transfer?.to ?? target?.target.assignment), stale);
  const credits = await attributionsForMeeting(ctx, tenantId, meeting._id);
  requireReview(bookingCloserOf(meeting, credits)?.userId === (transfer?.booked ?? target?.target.assignment), stale);
  if (existing) {
    requireReview(canonical(credits) === canonical(existing.credits) &&
      canonical(await ctx.db.get("opportunities", meeting.opportunityId)) === canonical(existing.deal), stale);
  }
  if (target?.priorDeal) {
    requireReview(meeting.opportunityId !== target.priorDeal._id &&
      canonical(await ctx.db.get("opportunities", target.priorDeal._id)) === canonical(target.priorDeal), stale);
  }
  const copy = decision.state.copy;
  if (copy) {
    await ctx.db.patch("calvanaReceipts", copy._id, {
      state: "ignored", transferCheck: undefined, coveredBy: held._id, reviewedAt, reviewedBy,
      reason: "Verified against the matching Calvana host change.",
    });
  }
  await ctx.db.patch("calvanaObjects", object._id, {
    heldReview: { kind, receiptId: held._id, key: plan.key, through: object.observed, reviewedAt, reviewedBy },
    driftReceiptId: undefined,
    transferReceiptId: undefined, transferAttempt: undefined, transferThrough,
    ...(kind === "person" && { contactReviewReceiptId: held._id }),
  });
  const form = decision.state.form;
  if (form) {
    await ctx.db.patch("calvanaObjects", form._id, kind === "person"
      ? { contactReviewReceiptId: held._id }
      : { setterReview: { receiptId: held._id, priorLeadId: target?.returning ? undefined : form.leadId } });
  }
  if (held.type === "booking.created") await resumeQueue(ctx, held);
  return { applied: true, meetingId: meeting._id };
}

export const commit = internalMutation({
  args: { item: subject, proof: historyProof, ...consent },
  handler: async (ctx, { item, proof, key, expiresAt }): Promise<Result> => {
    const s = await scope(ctx);
    const prior = await completed(ctx, s, item, key);
    if (prior) return prior;
    let decision: Decision;
    try {
      decision = await evaluate(ctx, s, item, proof, expiresAt);
      if (key !== decision.plan.key) return { applied: false, issue: stale };
    } catch (error) {
      return { applied: false, ...issue(error) };
    }
    // A rejection after the first write must roll the whole review back.
    try {
      return await applyReview(ctx, s, decision, proof);
    } catch {
      throw new ConvexError({ kind: "held_review_changed" });
    }
  },
});

async function verify(ctx: ActionCtx, item: Item, key?: string, expiresAt?: number) {
  const local: Preflight = await ctx.runQuery(internal.calvana.heldReview.source, { ...item, key, expiresAt });
  if (!("source" in local)) return local;
  try {
    return { proof: await readHeldHistory(ctx, local.source) };
  } catch (error) {
    // Reauthorize even when the provider check failed. If access was
    // revoked during the read, do not reveal which check failed.
    await ctx.runQuery(internal.calvana.heldReview.source, item);
    return issue(error);
  }
}

export const check = action({
  args: item,
  handler: async (ctx, args): Promise<Checked> => {
    await requireIdentity(ctx);
    const result = await verify(ctx, args);
    if (!("proof" in result)) return "issue" in result ? result : { issue: stale };
    return ctx.runQuery(internal.calvana.heldReview.preview,
      { item: args, proof: result.proof, expiresAt: Date.now() + 120_000 });
  },
});

export const confirm = action({
  args: { ...item, ...consent },
  handler: async (ctx, { key, expiresAt, ...args }): Promise<Result> => {
    await requireIdentity(ctx);
    if (!/^[0-9a-f]{64}$/.test(key) || !Number.isSafeInteger(expiresAt))
      return { applied: false, issue: stale };
    const result = await verify(ctx, args, key, expiresAt);
    if ("applied" in result) return result;
    if ("issue" in result) return { applied: false, ...result };
    try {
      return await ctx.runMutation(internal.calvana.heldReview.commit, { item: args, proof: result.proof, key, expiresAt });
    } catch (error) {
      if (error instanceof ConvexError && error.data?.kind === "held_review_changed")
        return { applied: false, issue: "Magnus couldn’t apply all the changes together. The booking remains on hold." };
      throw error;
    }
  },
});
