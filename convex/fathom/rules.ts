import { Migrations } from "@convex-dev/migrations";
import { v } from "convex/values";
import { components } from "../_generated/api";
import type { DataModel, Doc } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";

/**
 * The matching rules that act without a person, and what protects a person's
 * decision from them.
 *
 * Each rule is a switch on the tenant and starts off. A rule may only be
 * switched on, and the re-check may only write, once every recording a person
 * decided before `humanDecided` existed has been marked: until then a
 * recording someone reopened looks untouched, and a rule would decide it again.
 *
 * The mark is about which meetings a recording belongs to. Where each call
 * starts and ends on a recording of several calls is still the split check's
 * to answer for a part a person linked, until a person sets the times
 * (`installAgreed` in parts.ts leaves a split a person made alone).
 */
export type FathomRule = "overlap" | "timeName" | "nonSalesList";
export const FATHOM_RULES: FathomRule[] = ["overlap", "timeName", "nonSalesList"];

export const ruleOn = (tenant: Doc<"tenants"> | null, rule: FathomRule) =>
  tenant?.fathomRules?.[rule] === true;

/**
 * What every decision by a person writes on the recording it is about: the
 * mark, and no rule to credit for a decision that is now theirs.
 */
export const HUMAN_DECISION = { humanDecided: true as const, autoRule: undefined };

/** True when a person has decided about this recording, now or before an undo. */
export const decidedByPerson = (row: Doc<"callRecordings">) =>
  row.humanDecided === true ||
  row.matchedByUserId !== undefined ||
  row.matchMethod === "manual" ||
  row.decidedFrom !== undefined ||
  (row.rejectedMeetingIds?.length ?? 0) > 0;

/**
 * The traces a person's decision left on a recording before the mark existed.
 * A part carries its source's mark, so only sources are asked. "reopened" is
 * what an undo leaves: nothing matched, no parts, and two changes of revision.
 *
 * "reopened" is exact only for recordings from before the mark: since then
 * the matcher bumps a waiting recording's revision too, and so does the
 * re-check's reversal. So the backfill runs once, right after the deploy. A
 * recording the matcher touched twice before that gets the mark too, which
 * only leaves it for a person.
 */
export async function humanSignals(ctx: QueryCtx | MutationCtx, row: Doc<"callRecordings">) {
  if (row.sourceRecordingId !== undefined) return [];
  const signals: ("manual_method" | "matched_by_user" | "decided_from" | "rejected_meeting" | "manual_part" | "reopened")[] = [];
  if (row.matchMethod === "manual") signals.push("manual_method");
  if (row.matchedByUserId !== undefined) signals.push("matched_by_user");
  if (row.decidedFrom !== undefined) signals.push("decided_from");
  if ((row.rejectedMeetingIds?.length ?? 0) > 0) signals.push("rejected_meeting");
  // Retired parts too: a split a person made and later removed was still theirs.
  const parts = await ctx.db
    .query("callRecordings")
    .withIndex("by_sourceRecordingId_and_matchStatus", (q) => q.eq("sourceRecordingId", row._id))
    .take(200);
  if (
    parts.some(
      (part) =>
        part.matchMethod === "manual" ||
        part.matchedByUserId !== undefined ||
        part.slice?.verifiedBy === "manual",
    )
  )
    signals.push("manual_part");
  const live = parts.some((part) => part.matchStatus === "matched" && part.meetingId !== undefined);
  if (row.matchStatus === "unmatched" && !live && (row.partsRevision ?? 0) >= 2) signals.push("reopened");
  return signals;
}

const BACKFILL = "migrations:backfillFathomHumanDecided";
const ASSERT = "migrations:assertFathomHumanDecided";
const migrations = new Migrations<DataModel>(components.migrations);

/** Whether the backfill of `humanDecided` ran and its check passed after the latest run. */
export async function humanMarksChecked(ctx: QueryCtx | MutationCtx): Promise<boolean> {
  const statuses = await migrations.getStatus(ctx, { migrations: [BACKFILL, ASSERT] });
  const fill = statuses.find((s) => s.name.endsWith(":backfillFathomHumanDecided"));
  const check = statuses.find((s) => s.name.endsWith(":assertFathomHumanDecided"));
  return Boolean(
    fill?.isDone &&
      check?.isDone &&
      check.state === "success" &&
      fill.latestEnd !== undefined &&
      fill.latestEnd <= check.latestStart,
  );
}

export async function requireHumanMarksChecked(ctx: QueryCtx | MutationCtx) {
  if (!(await humanMarksChecked(ctx)))
    throw new Error(`Run ${BACKFILL}, then ${ASSERT}, first`);
}

/**
 * Switches one rule on or off for a tenant. Run from the CLI after the rule's
 * dry run has been read:
 * `npx convex run fathom/rules:setRule '{"tenantId":"...","rule":"overlap","on":true}'`.
 */
export const setRule = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    rule: v.union(v.literal("overlap"), v.literal("timeName"), v.literal("nonSalesList")),
    on: v.boolean(),
  },
  returns: v.object({
    overlap: v.boolean(),
    timeName: v.boolean(),
    nonSalesList: v.boolean(),
  }),
  handler: async (ctx, a) => {
    const tenant = await ctx.db.get("tenants", a.tenantId);
    if (!tenant) throw new Error("No such tenant");
    // Switching off needs no check: it only stops a rule.
    if (a.on) await requireHumanMarksChecked(ctx);
    const next = { ...tenant.fathomRules, [a.rule]: a.on, changedAt: Date.now() };
    await ctx.db.patch("tenants", tenant._id, { fathomRules: next });
    return {
      overlap: next.overlap === true,
      timeName: next.timeName === true,
      nonSalesList: next.nonSalesList === true,
    };
  },
});

export const rulesFor = internalQuery({
  args: { tenantId: v.id("tenants") },
  returns: v.object({
    overlap: v.boolean(),
    timeName: v.boolean(),
    nonSalesList: v.boolean(),
    humanMarksChecked: v.boolean(),
  }),
  handler: async (ctx, a) => {
    const tenant = await ctx.db.get("tenants", a.tenantId);
    return {
      overlap: ruleOn(tenant, "overlap"),
      timeName: ruleOn(tenant, "timeName"),
      nonSalesList: ruleOn(tenant, "nonSalesList"),
      humanMarksChecked: await humanMarksChecked(ctx),
    };
  },
});

/**
 * What the backfill would mark, one page at a time, without writing: the
 * count per trace. Pass the returned cursor back until it is null.
 */
export const humanMarkPreview = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    scanned: v.number(),
    alreadyMarked: v.number(),
    wouldMark: v.number(),
    bySignal: v.record(v.string(), v.number()),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, a) => {
    const page = await ctx.db.query("callRecordings").paginate({ cursor: a.cursor, numItems: 50 });
    const bySignal: Record<string, number> = {};
    let alreadyMarked = 0;
    let wouldMark = 0;
    for (const row of page.page) {
      if (row.humanDecided) {
        alreadyMarked++;
        continue;
      }
      const signals = await humanSignals(ctx, row);
      if (signals.length > 0) wouldMark++;
      for (const signal of signals) bySignal[signal] = (bySignal[signal] ?? 0) + 1;
    }
    return {
      scanned: page.page.length,
      alreadyMarked,
      wouldMark,
      bySignal,
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});
