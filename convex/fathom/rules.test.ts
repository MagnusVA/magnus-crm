import migrationsTest from "@convex-dev/migrations/test";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookingHarness } from "../../tests/bookingHarness";
import { harnessCloserId } from "../../tests/dealStageFixtures";
import { insertRecording, passHumanMarkCheck } from "../../tests/fathomRuleFixtures";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { migrations } from "../migrations";

const NOW = Date.parse("2026-12-08T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function fixture() {
  const f = await bookingHarness();
  migrationsTest.register(f.t);
  const userId = await f.t.run(harnessCloserId);
  return { ...f, userId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function run(f: Fixture, ref: Parameters<typeof getFunctionName>[0]) {
  await f.t.mutation(internal.migrations.run, { fn: getFunctionName(ref), reset: true });
  await f.t.finishAllScheduledFunctions(vi.runAllTimers);
  const [status] = await f.t.run((ctx) =>
    migrations.getStatus(ctx, { migrations: [ref as never] }),
  );
  return status;
}

/** One recording per trace a person's decision left before the mark existed, and two clean ones. */
async function seed(f: Fixture) {
  return f.t.run(async (ctx) => {
    let n = 0;
    const make = async (fields: Partial<Doc<"callRecordings">> = {}) => {
      const id = await insertRecording(ctx, {
        tenantId: f.tenantId,
        userId: f.userId,
        fathomRecordingId: ++n,
        at: NOW - n * 3_600_000,
      });
      await ctx.db.patch("callRecordings", id, fields);
      return id;
    };
    const splitByHand = await make({ matchStatus: "matched", scope: "shared", partsRevision: 3 });
    const part = await make({ sourceRecordingId: splitByHand, matchStatus: "ignored", matchMethod: "manual" });
    return {
      decided: {
        manual: await make({ matchMethod: "manual" }),
        matchedBy: await make({ matchedByUserId: f.userId }),
        decidedFrom: await make({ matchStatus: "ignored", decidedFrom: { revision: 1 } }),
        // Dismissed and reopened: the undo put everything else back.
        reopened: await make({ partsRevision: 2 }),
        reopenedShared: await make({ partsRevision: 2, scope: "shared" }),
        splitByHand,
      },
      clean: {
        untouched: await make(),
        suggestedOnce: await make({ partsRevision: 1 }),
        automatic: await make({ matchStatus: "matched", matchMethod: "speaker_name", partsRevision: 1 }),
        part,
      },
    };
  });
}

const marks = (f: Fixture, ids: Record<string, Doc<"callRecordings">["_id"]>) =>
  f.t.run(async (ctx) =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(ids).map(async ([key, id]) => [
          key,
          (await ctx.db.get("callRecordings", id))?.humanDecided === true,
        ]),
      ),
    ),
  );

describe("the mark on recordings a person decided", () => {
  it("is backfilled from every trace an earlier decision left, and from nothing else", async () => {
    const f = await fixture();
    const rows = await seed(f);
    const preview = await f.t.query(internal.fathom.rules.humanMarkPreview, { cursor: null });
    expect(preview).toMatchObject({ wouldMark: 6, alreadyMarked: 0, cursor: null });
    expect(preview.bySignal).toMatchObject({
      manual_method: 1, matched_by_user: 1, decided_from: 1, reopened: 2, manual_part: 1,
    });

    expect((await run(f, internal.migrations.assertFathomHumanDecided)).state).toBe("failed");
    expect((await run(f, internal.migrations.backfillFathomHumanDecided)).state).toBe("success");
    expect(await marks(f, rows.decided)).toEqual({
      manual: true, matchedBy: true, decidedFrom: true, reopened: true, reopenedShared: true, splitByHand: true,
    });
    expect(await marks(f, rows.clean)).toEqual({
      untouched: false, suggestedOnce: false, automatic: false, part: false,
    });
    expect((await run(f, internal.migrations.assertFathomHumanDecided)).state).toBe("success");
  });

  it("keeps every rule off until the backfill's check has passed", async () => {
    const f = await fixture();
    await seed(f);
    const on = { tenantId: f.tenantId, rule: "overlap" as const, on: true };
    const gate = "Run migrations:backfillFathomHumanDecided, then migrations:assertFathomHumanDecided, first";
    await expect(f.t.mutation(internal.fathom.rules.setRule, on)).rejects.toThrow(gate);
    await run(f, internal.migrations.backfillFathomHumanDecided);
    await expect(f.t.mutation(internal.fathom.rules.setRule, on)).rejects.toThrow(gate);
    // Switching off never needs the check.
    expect(await f.t.mutation(internal.fathom.rules.setRule, { ...on, on: false })).toMatchObject({ overlap: false });

    vi.setSystemTime(NOW + 1_000);
    await run(f, internal.migrations.assertFathomHumanDecided);
    expect(await f.t.mutation(internal.fathom.rules.setRule, on)).toEqual({
      overlap: true, timeName: false, nonSalesList: false,
    });
    expect(await f.t.query(internal.fathom.rules.rulesFor, { tenantId: f.tenantId })).toEqual({
      overlap: true, timeName: false, nonSalesList: false, humanMarksChecked: true,
    });

    // A backfill run after the check makes the check stale again.
    vi.setSystemTime(NOW + 2_000);
    await run(f, internal.migrations.backfillFathomHumanDecided);
    await expect(
      f.t.mutation(internal.fathom.rules.setRule, { ...on, rule: "timeName" }),
    ).rejects.toThrow(gate);
    vi.setSystemTime(NOW + 3_000);
    await passHumanMarkCheck(f.t);
    expect(await f.t.mutation(internal.fathom.rules.setRule, { ...on, rule: "timeName" }))
      .toMatchObject({ timeName: true, overlap: true });
  });
});
