import { describe, expect, it, vi } from "vitest";
import { getConvexSize } from "convex/values";
import { api } from "../_generated/api";
import { readCloserCalendarMeetings } from "./calendar";
import { closerBoundedReadFixture } from "../../tests/closerBoundedReadFixtures";
import { insertCloserPayment, insertProgram } from "../../tests/closerPipelineDeskFixtures";
import {
  DAY,
  HOUR,
  insertCloserDeal,
  insertCloserMeeting,
  MEETING_RANGE,
  seededCloserPipeline,
  T0,
} from "../../tests/closerPipelineFixtures";

// The closer's calendar shows canceled meetings and each meeting's deal
// position (docs/plans/phase-5-deal-status.md §6.3, from Q1).

describe("getMeetingsForRange", () => {
  it("returns the closer's meetings in the range, canceled ones included", async () => {
    const { harness, seed } = await seededCloserPipeline();
    const { meetings } = seed;

    const { meetings: calendar, isPartial } = await harness.closer.query(api.closer.calendar.getMeetingsForRange, MEETING_RANGE);

    expect(isPartial).toBe(false);

    // The reminder deal's meeting is before the range; the other closer's
    // meeting isn't the closer's.
    expect(calendar.map(({ meeting }) => meeting._id).sort()).toEqual(
      [
        meetings.bookedOld,
        meetings.booked,
        meetings.linkSent,
        meetings.won,
        meetings.lostByCloser,
        meetings.noShow,
        meetings.canceled,
      ].sort(),
    );
  });

  it("gives each meeting its deal's position and the loss the system wrote on the deal", async () => {
    const { harness, seed } = await seededCloserPipeline();
    const { meetings } = seed;

    const { meetings: calendar } = await harness.closer.query(api.closer.calendar.getMeetingsForRange, MEETING_RANGE);
    const byId = new Map(calendar.map((entry) => [entry.meeting._id, entry]));

    // A Calendly reschedule: the old slot canceled beside the new one, the
    // deal still Booked.
    expect(byId.get(meetings.bookedOld)).toMatchObject({
      meeting: { status: "canceled" },
      dealPosition: "booked",
      dealSystemLoss: null,
    });
    expect(byId.get(meetings.booked)).toMatchObject({
      meeting: { status: "scheduled" },
      dealPosition: "booked",
      dealSystemLoss: null,
    });
    // A no-show the closer sent a reschedule link from: the deal goes on.
    expect(byId.get(meetings.linkSent)).toMatchObject({
      meeting: { status: "no_show" },
      dealPosition: "follow_up",
      dealSystemLoss: null,
    });
    expect(byId.get(meetings.won)).toMatchObject({ dealPosition: "won", dealSystemLoss: null });
    expect(byId.get(meetings.lostByCloser)).toMatchObject({ dealPosition: "lost", dealSystemLoss: null });
    expect(byId.get(meetings.noShow)).toMatchObject({
      meeting: { status: "no_show" },
      dealPosition: "lost",
      dealSystemLoss: "no_show",
    });
    expect(byId.get(meetings.canceled)).toMatchObject({
      meeting: { status: "canceled" },
      dealPosition: "lost",
      dealSystemLoss: "canceled",
    });
  });

  it("returns what the calendar draws, with the deal's stage", async () => {
    const { harness, seed } = await seededCloserPipeline();

    const { meetings: calendar } = await harness.closer.query(api.closer.calendar.getMeetingsForRange, MEETING_RANGE);
    const booked = calendar.find(({ meeting }) => meeting._id === seed.meetings.booked)!;

    expect(Object.keys(booked).sort()).toEqual(
      ["dealOutcome", "dealPosition", "dealStage", "dealSystemLoss", "eventTypeName", "leadName", "meeting"].sort(),
    );
    expect(booked).toMatchObject({
      leadName: "Deal Person",
      eventTypeName: null,
      meeting: { durationMinutes: 30 },
      dealStage: "booked",
      dealOutcome: "open",
    });
  });

  it("gives a won deal its collected amount, without disputed payments or deposits", async () => {
    const { harness, seed } = await seededCloserPipeline();
    await harness.t.run(async (ctx) => {
      const programId = await ctx.db.insert("tenantPrograms", {
        tenantId: harness.tenantId,
        name: "Accelerator",
        normalizedName: "accelerator",
        createdAt: T0,
        createdByUserId: harness.closerId,
        updatedAt: T0,
      });
      const payment = (
        amountMinor: number,
        paymentType: "pif" | "split" | "deposit",
        status: "recorded" | "verified" | "disputed",
      ) =>
        ctx.db.insert("paymentRecords", {
          tenantId: harness.tenantId,
          opportunityId: seed.deals.won,
          attributedCloserId: harness.closerId,
          recordedByUserId: harness.closerId,
          amountMinor,
          currency: "USD",
          programId,
          programName: "Accelerator",
          paymentType,
          status,
          recordedAt: T0 + 2 * DAY,
          origin: "closer_meeting",
        });
      await payment(250_000, "split", "recorded");
      await payment(100_000, "split", "verified");
      await payment(50_000, "deposit", "recorded");
      await payment(70_000, "pif", "disputed");
    });

    const { meetings: calendar } = await harness.closer.query(api.closer.calendar.getMeetingsForRange, MEETING_RANGE);
    const byId = new Map(calendar.map((entry) => [entry.meeting._id, entry]));

    expect(byId.get(seed.meetings.won)?.wonAmount).toEqual({ amountMinor: 350_000, currency: "USD" });
    // Open and lost deals carry no amount.
    expect(byId.get(seed.meetings.booked)).not.toHaveProperty("wonAmount");
    expect(byId.get(seed.meetings.lostByCloser)).not.toHaveProperty("wonAmount");
  });

  it("shows a Calvana host the slot while protecting the other closer's deal details", async () => {
    const { harness, seed } = await closerBoundedReadFixture();
    const { tenantId, closerId, otherCloserId } = harness;
    const scheduledAt = T0 + DAY;
    const meetingId = await harness.t.run(async (ctx) => {
      const opportunityId = await insertCloserDeal(ctx, {
        tenantId,
        closerId: otherCloserId,
        status: "payment_received",
        createdAt: T0,
        fields: {
          eventTypeConfigId: seed.eventTypeConfigId,
          firstBookingProgramName: "Private program",
        },
      });
      const programId = await insertProgram(ctx, tenantId, otherCloserId, "Private program");
      await insertCloserPayment(ctx, {
        tenantId, closerId: otherCloserId, opportunityId, programId, amountMinor: 250_000,
      });
      return await ctx.db.insert("meetings", {
        tenantId,
        opportunityId,
        assignedCloserId: closerId,
        bookingProvider: "calvana",
        calvanaBookingId: "bkg_hosted",
        calvanaHostId: "mem_closer",
        scheduledAt,
        durationMinutes: 30,
        status: "scheduled",
        createdAt: T0,
        leadName: "Hosted Person",
        meetingJoinUrl: "https://meet.example.com/private",
        zoomJoinUrl: "https://zoom.example.com/private",
        meetingLocationType: "zoom",
      });
    });

    const { meetings } = await harness.closer.query(api.closer.calendar.getMeetingsForRange, MEETING_RANGE);
    const entry = meetings.find(({ meeting }) => meeting._id === meetingId)!;

    expect(entry).toMatchObject({
      meeting: { _id: meetingId, scheduledAt, durationMinutes: 30, status: "scheduled", hostOnly: true },
      leadName: "Hosted Person",
      eventTypeName: null,
      dealStage: null,
      dealOutcome: null,
      dealPosition: null,
      dealSystemLoss: null,
    });
    expect(entry).not.toHaveProperty("wonAmount");
    expect(entry.meeting).not.toHaveProperty("meetingJoinUrl");
    expect(entry.meeting).not.toHaveProperty("zoomJoinUrl");
    expect(entry.meeting).not.toHaveProperty("meetingLocationType");
    expect(entry.meeting).not.toHaveProperty("bookingProgramName");
  });

  it("marks a freed Calvana meeting and flags both calls if their live slots overlap", async () => {
    const { harness, seed } = await seededCloserPipeline();
    const { tenantId, closerId } = harness;
    const calvanaStart = T0 + DAY + HOUR;
    const adjacentStart = calvanaStart + HOUR / 2;
    const { overlapping, adjacent } = await harness.t.run(async (ctx) => {
      await ctx.db.patch("meetings", seed.meetings.booked, {
        calendlyEventUri: undefined,
        calendlyInviteeUri: undefined,
        bookingProvider: "calvana",
        calvanaBookingId: "bkg_free",
        calvanaHostId: "mem_closer",
        calvanaConfirmed: true,
        calvanaFree: true,
      });
      const overlapping = await insertCloserMeeting(ctx, {
        tenantId, closerId, opportunityId: seed.deals.sideDeal,
        scheduledAt: calvanaStart - HOUR / 4, status: "scheduled",
      });
      const adjacent = await insertCloserMeeting(ctx, {
        tenantId, closerId, opportunityId: seed.deals.linkSent,
        scheduledAt: adjacentStart, status: "scheduled",
      });
      await ctx.db.patch("meetings", seed.meetings.canceled, {
        calendlyEventUri: undefined,
        calendlyInviteeUri: undefined,
        bookingProvider: "calvana",
        calvanaBookingId: "bkg_canceled",
        calvanaHostId: "mem_closer",
        scheduledAt: adjacentStart + HOUR / 4,
      });
      return { overlapping, adjacent };
    });

    const { meetings } = await harness.closer.query(api.closer.calendar.getMeetingsForRange, MEETING_RANGE);
    const byId = new Map(meetings.map(({ meeting }) => [meeting._id, meeting]));

    expect(byId.get(seed.meetings.booked)).toMatchObject({ calvanaFree: true, overlap: true });
    expect(byId.get(overlapping)).toMatchObject({ overlap: true });
    expect(byId.get(adjacent)).toMatchObject({ status: "scheduled" });
    expect(byId.get(adjacent)).not.toHaveProperty("overlap", true);
    expect(byId.get(seed.meetings.canceled)).toMatchObject({ status: "canceled" });
    expect(byId.get(seed.meetings.canceled)).not.toHaveProperty("overlap", true);
  });

  it("refuses a range that ends before it starts", async () => {
    const { harness } = await seededCloserPipeline();
    await expect(
      harness.closer.query(api.closer.calendar.getMeetingsForRange, {
        startDate: MEETING_RANGE.endDate,
        endDate: MEETING_RANGE.startDate,
      }),
    ).rejects.toThrow("startDate must be earlier than endDate");
  });

  it("rejects more than 45 days but allows the full 45-day boundary", async () => {
    const { harness } = await closerBoundedReadFixture();
    await expect(harness.closer.query(api.closer.calendar.getMeetingsForRange, {
      startDate: T0, endDate: T0 + 45 * DAY + 1,
    })).rejects.toThrow("Calendar range cannot exceed 45 days");
    const result = await harness.closer.query(api.closer.calendar.getMeetingsForRange, {
      startDate: T0, endDate: T0 + 45 * DAY,
    });
    expect(result.meetings).toHaveLength(3);
    expect(result.isPartial).toBe(false);
  });

  it("caps the meeting rows while keeping canceled meetings", async () => {
    const { harness, seed } = await closerBoundedReadFixture();
    const result = await harness.t.run((ctx) =>
      readCloserCalendarMeetings(ctx, harness.tenantId, harness.closerId, T0, T0 + 10, 2),
    );
    expect(result.isPartial).toBe(true);
    expect(result.meetings.map(({ meeting }) => meeting._id)).toEqual(seed.meetings.slice(0, 2));
    expect(result.meetings[0].meeting.status).toBe("canceled");
  });

  it("deduplicates deal and event type joins and keeps reassigned deals' labels", async () => {
    const { harness, seed } = await closerBoundedReadFixture();
    await harness.t.run(async (ctx) => {
      const get = vi.spyOn(ctx.db, "get");
      const result = await readCloserCalendarMeetings(ctx, harness.tenantId, harness.closerId, T0, T0 + 10, 3);
      expect(result.isPartial).toBe(false);
      expect(result.meetings.map((meeting) => meeting.eventTypeName)).toEqual(["Bounded call", "Bounded call", "Bounded call"]);
      expect(result.meetings[2].dealPosition).toBe("booked");
      expect(get.mock.calls).toEqual([
        ["opportunities", seed.ownDeal], ["opportunities", seed.reassignedDeal],
        ["eventTypeConfigs", seed.eventTypeConfigId],
      ]);
    });
  });

  it("reports partial at the byte budget below the row cap", async () => {
    const { harness, seed } = await closerBoundedReadFixture();
    await harness.t.run(async (ctx) => {
      const first = (await ctx.db.get("meetings", seed.meetings[0]))!;
      const result = await readCloserCalendarMeetings(ctx, harness.tenantId, harness.closerId, T0, T0 + 10, 10, getConvexSize(first));
      expect(result.isPartial).toBe(true);
      expect(result.meetings).toHaveLength(1);
    });
  });

  it("keeps missing-deal labels and the meeting's name fallback", async () => {
    const { harness, seed } = await closerBoundedReadFixture();
    await harness.t.run(async (ctx) => {
      await ctx.db.delete("opportunities", seed.ownDeal);
      await ctx.db.patch("meetings", seed.meetings[0], { leadName: undefined });
    });
    const result = await harness.closer.query(api.closer.calendar.getMeetingsForRange, {
      startDate: T0, endDate: T0 + 10,
    });
    expect(result.isPartial).toBe(false);
    expect(result.meetings[0]).toMatchObject({
      meeting: { _id: seed.meetings[0], status: "canceled" },
      leadName: "Unknown", eventTypeName: null,
      dealStage: null, dealOutcome: null, dealPosition: null, dealSystemLoss: null,
    });
  });

  it("returns a complete empty result when the range has no meetings", async () => {
    const { harness } = await closerBoundedReadFixture();
    await expect(harness.closer.query(api.closer.calendar.getMeetingsForRange, {
      startDate: T0 + DAY, endDate: T0 + 2 * DAY,
    })).resolves.toEqual({ meetings: [], isPartial: false });
  });
});
