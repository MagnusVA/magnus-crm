import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closerPipelineHarness,
  DAY,
  HOUR,
  insertCloserMeeting,
  T0,
} from "../../tests/closerPipelineFixtures";
import { insertDeal } from "../../tests/dealStageFixtures";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { attributionsForMeeting, recordBookingAttribution } from "../lib/attribution/dealAttributions";
import { patchOpportunityLifecycle } from "../lib/opportunityActivity";
import { syncOpportunityMeetingsAssignedCloser } from "../lib/syncOpportunityMeetingsAssignedCloser";
import { insertMeetingAggregate } from "../reporting/writeHooks";
import { loadCoverageInput } from "./coverage";

async function fixture() {
  const h = await closerPipelineHarness();
  const { tenantId, closerId, t } = h;
  const addDeal = (source: "calendly" | "calvana" = "calendly") =>
    t.run((ctx) =>
      insertDeal(ctx, { tenantId, source, status: "scheduled", fields: { assignedCloserId: closerId } }),
    );
  const addCalendly = (opportunityId: Id<"opportunities">, scheduledAt: number) =>
    t.run(async (ctx) => {
      const id = await insertCloserMeeting(ctx, {
        tenantId,
        opportunityId,
        closerId,
        status: "scheduled",
        scheduledAt,
      });
      await insertMeetingAggregate(ctx, id);
      return id;
    });
  const addCalvana = (
    opportunityId: Id<"opportunities">,
    scheduledAt: number,
    status: Doc<"meetings">["status"] = "scheduled",
  ) =>
    t.run(async (ctx) => {
      const id = await ctx.db.insert("meetings", {
        tenantId,
        opportunityId,
        assignedCloserId: closerId,
        bookingProvider: "calvana",
        calvanaBookingId: `bkg_${scheduledAt}`,
        calvanaHostId: "mem_original",
        status,
        scheduledAt,
        durationMinutes: 30,
        createdAt: scheduledAt - DAY,
      });
      const meeting = await insertMeetingAggregate(ctx, id);
      await recordBookingAttribution(ctx, { meeting, credit: {} });
      return id;
    });
  const meetingState = (id: Id<"meetings">) =>
    t.run(async (ctx) => ({
      meeting: await ctx.db.get("meetings", id),
      credits: await attributionsForMeeting(ctx, tenantId, id),
    }));
  const dealState = (id: Id<"opportunities">) => t.run((ctx) => ctx.db.get("opportunities", id));
  const addAbsence = () =>
    t.run(async (ctx) => {
      const admin = await ctx.db
        .query("users")
        .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_admin"))
        .unique();
      return await ctx.db.insert("closerUnavailability", {
        tenantId,
        closerId,
        date: T0,
        isFullDay: true,
        reason: "sick",
        createdByUserId: admin!._id,
        createdAt: T0 - DAY,
      });
    });
  return { ...h, addDeal, addCalendly, addCalvana, addAbsence, meetingState, dealState };
}

async function absenceFixture() {
  const h = await fixture();
  const unavailabilityId = await h.addAbsence();
  const opportunityId = await h.addDeal("calvana");
  const meetingId = await h.addCalvana(opportunityId, T0 + 10 * HOUR);
  const state = async () => ({
    ...(await h.meetingState(meetingId)),
    deal: await h.dealState(opportunityId),
  });
  return { ...h, unavailabilityId, meetingId, state };
}

describe("Calvana bookings during a closer absence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 - DAY);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("shows the provider of the affected booking", async () => {
    const h = await absenceFixture();
    const result = await h.admin.query(api.unavailability.queries.getUnavailabilityWithMeetings, {
      unavailabilityId: h.unavailabilityId,
    });
    expect(result.affectedMeetings).toMatchObject([
      { meetingId: h.meetingId, bookingProvider: "calvana", status: "scheduled" },
    ]);
  });

  it("leaves the Calvana call unassigned while distributing a Calendly call", async () => {
    const h = await absenceFixture();
    const legacyId = await h.addCalendly(await h.addDeal(), T0 + 11 * HOUR);
    const before = await h.state();
    const result = await h.admin.mutation(api.unavailability.redistribution.autoDistributeMeetings, {
      unavailabilityId: h.unavailabilityId,
      meetingIds: [h.meetingId, legacyId],
      candidateCloserIds: [h.otherCloserId],
    });
    expect(result.assigned).toMatchObject([{ meetingId: legacyId, toCloserId: h.otherCloserId }]);
    expect(result.unassigned).toEqual([
      { meetingId: h.meetingId, reason: expect.stringMatching(/Calvana/i) },
    ]);
    expect(await h.state()).toEqual(before);
  });

  it.each(["assign", "cancel"] as const)("refuses a local %s for a Calvana call", async (action) => {
    const h = await absenceFixture();
    const before = await h.state();
    await expect(
      h.admin.mutation(api.unavailability.redistribution.manuallyResolveMeeting, {
        meetingId: h.meetingId,
        unavailabilityId: h.unavailabilityId,
        action,
        ...(action === "assign" ? { targetCloserId: h.otherCloserId } : {}),
      }),
    ).rejects.toThrow(/Calvana/i);
    expect(await h.state()).toEqual(before);
  });

  it("blocks web reassignment of a Calendly call on a deal with a scheduled Calvana call", async () => {
    const h = await fixture();
    const unavailabilityId = await h.addAbsence();
    const opportunityId = await h.addDeal();
    const meetingId = await h.addCalendly(opportunityId, T0 + 10 * HOUR);
    const calvanaId = await h.addCalvana(opportunityId, T0 + DAY + 10 * HOUR);
    const state = () =>
      Promise.all([h.dealState(opportunityId), h.meetingState(meetingId), h.meetingState(calvanaId)]);
    const before = await state();

    const result = await h.admin.mutation(api.unavailability.redistribution.autoDistributeMeetings, {
      unavailabilityId,
      meetingIds: [meetingId],
      candidateCloserIds: [h.otherCloserId],
    });
    expect(result.assigned).toEqual([]);
    expect(result.unassigned).toEqual([{ meetingId, reason: expect.stringMatching(/Calvana/i) }]);
    expect(await state()).toEqual(before);

    await expect(
      h.admin.mutation(api.unavailability.redistribution.manuallyResolveMeeting, {
        unavailabilityId,
        meetingId,
        action: "assign",
        targetCloserId: h.otherCloserId,
      }),
    ).rejects.toThrow(/Calvana/i);
    expect(await state()).toEqual(before);
  });

  it("cancels the Calendly call and keeps its deal open for the scheduled Calvana call", async () => {
    const h = await fixture();
    const unavailabilityId = await h.addAbsence();
    const opportunityId = await h.addDeal();
    const meetingId = await h.addCalendly(opportunityId, T0 + 10 * HOUR);
    const calvanaId = await h.addCalvana(opportunityId, T0 + DAY + 10 * HOUR);
    const before = await h.meetingState(calvanaId);

    const result = await h.admin.mutation(api.unavailability.redistribution.manuallyResolveMeeting, {
      unavailabilityId,
      meetingId,
      action: "cancel",
    });
    expect(result).toMatchObject({ action: "canceled" });
    expect((await h.meetingState(meetingId)).meeting?.status).toBe("canceled");
    expect(await h.meetingState(calvanaId)).toEqual(before);
    expect(await h.dealState(opportunityId)).toMatchObject({
      outcome: "open",
      assignedCloserId: h.closerId,
      nextMeetingId: calvanaId,
    });
  });

  it("leaves deals with a live Calvana call out of MCP coverage, even outside the absence window", async () => {
    const h = await fixture();
    const calvanaDeal = await h.addDeal("calvana");
    const mixedDeal = await h.addDeal();
    const legacyDeal = await h.addDeal();
    await h.addCalvana(calvanaDeal, T0 + 10 * HOUR);
    await h.addCalendly(mixedDeal, T0 + 11 * HOUR);
    await h.addCalvana(mixedDeal, T0 + DAY + 11 * HOUR);
    const legacyId = await h.addCalendly(legacyDeal, T0 + 12 * HOUR);

    const input = await h.t.run((ctx) =>
      loadCoverageInput(ctx, {
        tenantId: h.tenantId,
        closerId: h.closerId,
        candidateCloserIds: [h.otherCloserId],
        rangeStart: T0,
        rangeEnd: T0 + DAY,
        now: T0 - DAY,
      }),
    );
    if (!input.ok) throw new Error(input.message);
    expect(input.deals).toMatchObject([{ opportunityId: legacyDeal, affectedMeetingIds: [legacyId] }]);
    expect(input.skipped).toEqual([
      { opportunityId: calvanaDeal, reason: expect.stringMatching(/Calvana/i) },
      { opportunityId: mixedDeal, reason: expect.stringMatching(/Calvana/i) },
    ]);
  });

  it("preserves Calvana slot ownership and booking credit during a legacy owner sync", async () => {
    const h = await fixture();
    const opportunityId = await h.addDeal();
    const canceledId = await h.addCalvana(opportunityId, T0 - HOUR, "canceled");
    const upcomingId = await h.addCalvana(opportunityId, T0 + HOUR);
    const legacyId = await h.addCalendly(opportunityId, T0 + 2 * HOUR);
    const before = await Promise.all([h.meetingState(canceledId), h.meetingState(upcomingId)]);
    for (const { credits } of before) {
      expect(credits).toMatchObject([{ source: { kind: "booking_closer", userId: h.closerId } }]);
    }

    const changed = await h.t.run(async (ctx) => {
      await patchOpportunityLifecycle(ctx, opportunityId, { assignedCloserId: h.otherCloserId });
      return await syncOpportunityMeetingsAssignedCloser(ctx, opportunityId, h.otherCloserId);
    });
    expect(changed).toBe(1);
    expect((await h.meetingState(legacyId)).meeting?.assignedCloserId).toBe(h.otherCloserId);
    expect(await Promise.all([h.meetingState(canceledId), h.meetingState(upcomingId)])).toEqual(before);
  });
});
