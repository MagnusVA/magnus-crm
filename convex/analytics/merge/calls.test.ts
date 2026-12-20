import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../_generated/api";
import {
  callsReportFixture,
  identity,
  now,
  windows,
} from "../../../tests/callsReportFixtures";
import { expectMergedAnswer } from "../../../tests/analyticsMerge";
import { mergeCallsSummary } from "./calls";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());
describe("Calls split merge", () => {
  it("adds adjacent windows including moved slots and rebooks", async () => {
    const f = await callsReportFixture();
    const result = await expectMergedAnswer({
      t: f.t,
      identity,
      live: api.reports.calls.getCallsSummary,
      ...windows,
      merge: mergeCallsSummary,
    });
    const twice = mergeCallsSummary(result.whole, result.whole);
    expect(twice.owed).toHaveLength(result.whole.owed.length);
    expect(twice.recordMinutes).toHaveLength(
      2 * result.whole.recordMinutes.length,
    );
  });
  it("adds Calvana slots and due calls across the historical and live windows", async () => {
    const f = await callsReportFixture();
    await f.t.run(async ctx => {
      for (const id of [f.noShow, f.owed, f.canceled]) {
        await ctx.db.patch("meetings", id, {
          bookingProvider: "calvana",
          calendlyEventUri: undefined,
          calendlyInviteeUri: undefined,
        });
      }
    });
    const { history, today, whole } = await expectMergedAnswer({
      t: f.t,
      identity,
      live: api.reports.calls.getCallsSummary,
      ...windows,
      merge: mergeCallsSummary,
    });
    expect(history.calvana).toEqual({ slots: 1, due: 1 });
    expect(today.calvana).toEqual({ slots: 2, due: 1 });
    expect(whole.calvana).toEqual({ slots: 3, due: 2 });
    expect(whole.counts).toMatchObject({ noShow: 1, notRecorded: 1 });
    expect(whole.mode.standard).toEqual({ held: 4, noShow: 0, notRecorded: 0 });
  });
});
