import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { reconcileBookingFact } from "../pipeline/bookingFacts";
import { meetingsByStatus } from "../reporting/aggregates";
import { insertProgram } from "../../tests/enrollmentFixtures";
import {
  inviteeUri,
  minutesFromNow,
  missedMeetingHarness,
  type Booking,
  type MissedMeetingHarness,
} from "../../tests/missedMeetingFixtures";
import { storeProofFile } from "../../tests/proofFixtures";
import { meetingStatsTotals } from "../../tests/reportStageFixtures";

// A canceled or no-show call with a confirmed recording takes a result, which
// marks it held in the same save (lib/missedMeetingResult.ts).

afterEach(() => vi.useRealTimers());

const DAY = 24 * 60 * 60_000;
let recordingIds = 0;

type Deal = { opportunityId: Id<"opportunities">; meetingId: Id<"meetings">; booking: Booking };

async function bookCall(h: MissedMeetingHarness, key: string): Promise<Deal> {
  const booking: Booking = { key, start: minutesFromNow(60) };
  const deal = await h.book(booking, new Date(Date.now()).toISOString());
  return { ...deal, booking };
}

/** The person canceled in Calendly before the call; the deal closes lost. */
async function canceledCall(h: MissedMeetingHarness, key: string) {
  const deal = await bookCall(h, key);
  await h.deliver("invitee.canceled", { ...deal.booking, canceled: {} }, minutesFromNow(30));
  // The call took place anyway, and is over.
  h.clockAt(minutesFromNow(120));
  return deal;
}

/** Calendly reported a no-show after the slot. */
async function calendlyNoShow(h: MissedMeetingHarness, key: string) {
  const deal = await bookCall(h, key);
  await h.deliver("invitee_no_show.created", deal.booking, minutesFromNow(100));
  return deal;
}

/** The closer marked the no-show in Magnus. */
async function magnusNoShow(h: MissedMeetingHarness, key: string) {
  const deal = await bookCall(h, key);
  h.clockAt(minutesFromNow(70));
  await h.closer.mutation(api.closer.noShowActions.markNoShow, {
    meetingId: deal.meetingId,
    reason: "no_response",
  });
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  return deal;
}

/** A recording matched to the meeting as one call. */
async function confirmRecording(h: MissedMeetingHarness, meetingId: Id<"meetings">) {
  await h.t.run(async (ctx) => {
    const meeting = (await ctx.db.get("meetings", meetingId))!;
    recordingIds += 1;
    await ctx.db.insert("callRecordings", {
      tenantId: meeting.tenantId,
      recordedByUserId: meeting.assignedCloserId,
      recordedByEmail: "closer@example.com",
      meetingId,
      fathomRecordingId: recordingIds,
      url: `https://fathom.video/calls/${recordingIds}`,
      shareUrl: `https://fathom.video/share/${recordingIds}`,
      title: "Sales call",
      recordingStartAt: meeting.scheduledAt,
      recordingEndAt: meeting.scheduledAt + 30 * 60_000,
      inviteeEmails: [],
      matchStatus: "matched",
      matchMethod: "time_email",
      createdAt: meeting.scheduledAt,
      matchedAt: meeting.scheduledAt,
      scope: "single",
    });
  });
}

/** A part of a longer recording, verified by a person or only by the models. */
async function recordingPart(
  h: MissedMeetingHarness,
  meetingId: Id<"meetings">,
  verifiedBy: "manual" | "consensus",
) {
  await h.t.run(async (ctx) => {
    const meeting = (await ctx.db.get("meetings", meetingId))!;
    const base = {
      tenantId: meeting.tenantId,
      recordedByUserId: meeting.assignedCloserId,
      recordedByEmail: "closer@example.com",
      url: "https://fathom.video/calls/shared",
      shareUrl: "https://fathom.video/share/shared",
      title: "Sales calls",
      recordingStartAt: meeting.scheduledAt,
      recordingEndAt: meeting.scheduledAt + 90 * 60_000,
      inviteeEmails: [],
      createdAt: meeting.scheduledAt,
    };
    recordingIds += 1;
    const sourceId = await ctx.db.insert("callRecordings", {
      ...base,
      fathomRecordingId: recordingIds,
      matchStatus: "matched",
      scope: "shared",
    });
    await ctx.db.insert("callRecordings", {
      ...base,
      fathomRecordingId: recordingIds,
      meetingId,
      sourceRecordingId: sourceId,
      matchStatus: "matched",
      transcriptStorageId: await ctx.storage.store(new Blob(["lines"])),
      slice: { startLine: 0, endLineExclusive: 10, startMs: 0, endMs: 60_000, verifiedBy, epoch: 0 },
    });
  });
}

async function detail(h: MissedMeetingHarness, meetingId: Id<"meetings">, as: "closer" | "admin" = "closer") {
  return await h[as].query(api.closer.meetingDetail.getMeetingDetail, { meetingId });
}

async function rows(h: MissedMeetingHarness, deal: Deal) {
  return await h.t.run(async (ctx) => ({
    meeting: (await ctx.db.get("meetings", deal.meetingId))!,
    deal: (await ctx.db.get("opportunities", deal.opportunityId))!,
    events: (
      await ctx.db
        .query("domainEvents")
        .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
          q.eq("tenantId", h.tenantId).eq("entityType", "meeting").eq("entityId", deal.meetingId),
        )
        .take(20)
    ).map((event) => ({
      eventType: event.eventType,
      source: event.source,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
    })),
  }));
}

async function program(h: MissedMeetingHarness) {
  return await h.t.run((ctx) => insertProgram(ctx, h.tenantId, "Program"));
}

async function reminder(h: MissedMeetingHarness, deal: Deal, expectedStatus: "canceled" | "no_show", as: "closer" | "admin") {
  const args = {
    opportunityId: deal.opportunityId,
    meetingId: deal.meetingId,
    contactMethod: "call" as const,
    reminderScheduledAt: Date.now() + DAY,
    expectedStatus,
  };
  if (as === "closer")
    await h.closer.mutation(api.closer.followUpMutations.createManualReminderFollowUpPublic, args);
  else await h.admin.mutation(api.admin.meetingActions.adminCreateManualReminder, args);
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
}

describe("a result on a missed meeting with a confirmed recording", () => {
  it("lets the closer log a payment on a canceled call, which marks it held and survives a replayed cancel", async () => {
    const h = await missedMeetingHarness();
    const deal = await canceledCall(h, "canceled-paid");
    await confirmRecording(h, deal.meetingId);
    expect((await detail(h, deal.meetingId)).missedResult).toEqual({ status: "canceled", canRecord: true });
    expect((await rows(h, deal)).deal).toMatchObject({ stage: "closed", outcome: "lost", lostReason: "canceled" });

    await h.closer.mutation(api.closer.payments.logPayment, {
      opportunityId: deal.opportunityId,
      meetingId: deal.meetingId,
      amount: 500,
      currency: "USD",
      programId: await program(h),
      paymentType: "pif",
      proofFileId: await storeProofFile(h.t),
      expectedStatus: "canceled",
    });
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);

    const after = await rows(h, deal);
    expect(after.meeting).toMatchObject({ status: "held" });
    expect(after.meeting.canceledAt).toBeUndefined();
    expect(after.meeting.heldMarkedAt).toBeDefined();
    expect(after.deal).toMatchObject({ stage: "closed", outcome: "won" });
    expect(after.deal.lostReason).toBeUndefined();
    expect(after.events.at(-1)).toEqual({
      eventType: "meeting.missed_corrected",
      source: "closer",
      fromStatus: "canceled",
      toStatus: "held",
    });
    expect((await detail(h, deal.meetingId)).missedResult).toBeNull();

    // Calendly re-applies its stored cancel on a later delivery: held stays held.
    await h.t.run((ctx) =>
      reconcileBookingFact(
        ctx,
        h.tenantId,
        `https://api.calendly.com/scheduled_events/${deal.booking.key}`,
        inviteeUri(deal.booking.key),
      ),
    );
    await h.deliver("invitee.canceled", { ...deal.booking, canceled: {} }, minutesFromNow(5));
    const replayed = await rows(h, deal);
    expect(replayed.meeting).toMatchObject({ status: "held" });
    expect(replayed.deal).toMatchObject({ stage: "closed", outcome: "won" });
  });

  it("lets an admin mark a Calendly no-show lost from its recording", async () => {
    const h = await missedMeetingHarness();
    const deal = await calendlyNoShow(h, "calendly-no-show");
    await confirmRecording(h, deal.meetingId);
    expect((await rows(h, deal)).meeting).toMatchObject({ status: "no_show", noShowSource: "calendly_webhook" });
    // The ordinary undo refuses a Calendly no-show on purpose.
    await expect(
      h.admin.mutation(api.closer.noShowActions.undoNoShow, { meetingId: deal.meetingId }),
    ).rejects.toThrow();

    await h.admin.mutation(api.admin.meetingActions.adminMarkAsLost, {
      opportunityId: deal.opportunityId,
      meetingId: deal.meetingId,
      reason: "Too expensive",
      expectedStatus: "no_show",
    });
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const after = await rows(h, deal);
    expect(after.meeting).toMatchObject({ status: "held" });
    expect(after.meeting.noShowSource).toBeUndefined();
    expect(after.meeting.noShowMarkedAt).toBeUndefined();
    expect(after.deal).toMatchObject({ stage: "closed", outcome: "lost", lostReason: "Too expensive" });
    expect(after.deal.lostByUserId).toBeDefined();

    // Calendly withdrawing or repeating its no-show leaves the held call alone.
    await h.deliver("invitee_no_show.deleted", deal.booking, minutesFromNow(5));
    await h.deliver("invitee_no_show.created", deal.booking, minutesFromNow(10));
    expect((await rows(h, deal)).meeting).toMatchObject({ status: "held" });
  });

  it("lets the closer set a follow-up on a no-show they marked, and an admin on a canceled call", async () => {
    const h = await missedMeetingHarness();
    const noShow = await magnusNoShow(h, "magnus-no-show");
    await confirmRecording(h, noShow.meetingId);
    await reminder(h, noShow, "no_show", "closer");
    const first = await rows(h, noShow);
    expect(first.meeting).toMatchObject({ status: "held" });
    expect(first.deal).toMatchObject({ stage: "follow_up", outcome: "open" });

    const canceled = await canceledCall(h, "admin-canceled");
    await confirmRecording(h, canceled.meetingId);
    await reminder(h, canceled, "canceled", "admin");
    const second = await rows(h, canceled);
    expect(second.meeting).toMatchObject({ status: "held" });
    expect(second.deal).toMatchObject({ stage: "follow_up", outcome: "open" });
    expect(second.events.at(-1)).toMatchObject({ eventType: "meeting.missed_corrected", source: "admin" });
  });

  it("refuses a stale card, and leaves everything as it was", async () => {
    const h = await missedMeetingHarness();
    const deal = await canceledCall(h, "stale");
    await confirmRecording(h, deal.meetingId);
    await expect(
      h.closer.mutation(api.closer.meetingActions.markAsLost, {
        opportunityId: deal.opportunityId,
        meetingId: deal.meetingId,
        expectedStatus: "no_show",
      }),
    ).rejects.toThrow("This call changed since you opened it");
    const after = await rows(h, deal);
    expect(after.meeting).toMatchObject({ status: "canceled" });
    expect(after.deal).toMatchObject({ stage: "closed", outcome: "lost", lostReason: "canceled" });
  });

  it("refuses a moved slot and points to the new meeting", async () => {
    const h = await missedMeetingHarness();
    const deal = await bookCall(h, "moved-old");
    const moved: Booking = { key: "moved-new", start: minutesFromNow(24 * 60), oldInvitee: inviteeUri("moved-old") };
    await h.deliver("invitee.canceled", { ...deal.booking, canceled: { rescheduledTo: inviteeUri("moved-new") } }, minutesFromNow(10));
    await h.book(moved, minutesFromNow(11));
    await confirmRecording(h, deal.meetingId);
    const replacement = (await h.meeting("moved-new"))!;
    expect((await detail(h, deal.meetingId)).missedResult).toMatchObject({
      status: "canceled",
      canRecord: false,
      replacementMeetingId: replacement._id,
    });
    await expect(
      h.closer.mutation(api.closer.meetingActions.markAsLost, {
        opportunityId: deal.opportunityId,
        meetingId: deal.meetingId,
        expectedStatus: "canceled",
      }),
    ).rejects.toThrow("This call was moved");
  });

  it("refuses when the deal has a newer booking or a payment", async () => {
    const h = await missedMeetingHarness();
    const deal = await magnusNoShow(h, "rebooked");
    await confirmRecording(h, deal.meetingId);
    // A second call on the same deal, booked after the no-show.
    await h.t.run(async (ctx) => {
      const meeting = (await ctx.db.get("meetings", deal.meetingId))!;
      const { _id, _creationTime, ...fields } = meeting;
      void _id;
      void _creationTime;
      await ctx.db.insert("meetings", {
        ...fields,
        status: "scheduled",
        scheduledAt: meeting.scheduledAt + 2 * DAY,
        calendlyEventUri: "https://api.calendly.com/scheduled_events/rebooked-2",
        calendlyInviteeUri: "https://api.calendly.com/scheduled_events/rebooked-2/invitees/person",
        noShowMarkedAt: undefined,
        noShowSource: undefined,
        noShowReason: undefined,
        noShowMarkedByUserId: undefined,
      });
    });
    expect((await detail(h, deal.meetingId)).missedResult).toMatchObject({ canRecord: false });
    await expect(
      reminder(h, deal, "no_show", "closer"),
    ).rejects.toThrow("newer booking");

    const paid = await canceledCall(h, "paid-already");
    await confirmRecording(h, paid.meetingId);
    await h.t.run(async (ctx) => {
      const opportunity = (await ctx.db.get("opportunities", paid.opportunityId))!;
      await ctx.db.insert("paymentRecords", {
        tenantId: opportunity.tenantId,
        opportunityId: paid.opportunityId,
        attributedCloserId: opportunity.assignedCloserId!,
        recordedByUserId: opportunity.assignedCloserId!,
        amountMinor: 100,
        currency: "USD",
        programId: await insertProgram(ctx, opportunity.tenantId, "Paid program"),
        programName: "Paid program",
        paymentType: "pif",
        status: "recorded",
        statusChangedAt: Date.now(),
        recordedAt: Date.now(),
        origin: "closer_reminder",
      } as never);
    });
    await expect(
      reminder(h, paid, "canceled", "admin"),
    ).rejects.toThrow("already has a payment");
  });

  it("is not eligible without a recording, or with a part nobody verified", async () => {
    const h = await missedMeetingHarness();
    const none = await canceledCall(h, "no-recording");
    expect((await detail(h, none.meetingId)).missedResult).toBeNull();
    await expect(reminder(h, none, "canceled", "closer")).rejects.toThrow("no confirmed recording");

    const waiting = await canceledCall(h, "waiting-part");
    await recordingPart(h, waiting.meetingId, "consensus");
    expect((await detail(h, waiting.meetingId)).missedResult).toBeNull();
    await expect(reminder(h, waiting, "canceled", "closer")).rejects.toThrow("no confirmed recording");

    const verified = await canceledCall(h, "verified-part");
    await recordingPart(h, verified.meetingId, "manual");
    expect((await detail(h, verified.meetingId)).missedResult).toEqual({ status: "canceled", canRecord: true });
    await reminder(h, verified, "canceled", "closer");
    expect((await rows(h, verified)).meeting).toMatchObject({ status: "held" });
  });

  it("keeps the ordinary missed-meeting refusal when the card sends no status", async () => {
    const h = await missedMeetingHarness();
    const deal = await canceledCall(h, "no-expected");
    await confirmRecording(h, deal.meetingId);
    await expect(
      h.closer.mutation(api.closer.meetingActions.markAsLost, {
        opportunityId: deal.opportunityId,
        meetingId: deal.meetingId,
      }),
    ).rejects.toThrow("Meeting is not scheduled");
    expect((await rows(h, deal)).meeting).toMatchObject({ status: "canceled" });
  });

  it("refuses another closer and another tenant", async () => {
    const h = await missedMeetingHarness();
    const deal = await canceledCall(h, "not-yours");
    await confirmRecording(h, deal.meetingId);
    await h.t.run(async (ctx) => {
      await ctx.db.insert("users", {
        tenantId: h.tenantId,
        workosUserId: "user_closer_2",
        email: "closer2@example.com",
        role: "closer",
        isActive: true,
      });
      const otherTenant = await ctx.db.insert("tenants", {
        businessDayAppliedVersion: 0,
        companyName: "Other",
        contactEmail: "other@example.com",
        workosOrgId: "org_other",
        status: "active",
        inviteExpiresAt: 0,
        createdBy: "test",
      });
      await ctx.db.insert("users", {
        tenantId: otherTenant,
        workosUserId: "user_other_admin",
        email: "other@example.com",
        role: "tenant_admin",
        isActive: true,
      });
    });
    const otherCloser = h.t.withIdentity({ subject: "user_closer_2", org_id: "org_test" });
    const otherAdmin = h.t.withIdentity({ subject: "user_other_admin", org_id: "org_other" });
    const args = {
      opportunityId: deal.opportunityId,
      meetingId: deal.meetingId,
      contactMethod: "call" as const,
      reminderScheduledAt: Date.now() + DAY,
      expectedStatus: "canceled" as const,
    };
    await expect(
      otherCloser.mutation(api.closer.followUpMutations.createManualReminderFollowUpPublic, args),
    ).rejects.toThrow("Not your meeting");
    await expect(
      otherAdmin.mutation(api.admin.meetingActions.adminCreateManualReminder, args),
    ).rejects.toThrow();
    expect((await rows(h, deal)).meeting).toMatchObject({ status: "canceled" });
  });

  it("moves a correction weeks later from the missed bucket to one held call on the original day", async () => {
    const h = await missedMeetingHarness();
    const deal = await canceledCall(h, "weeks-later");
    await confirmRecording(h, deal.meetingId);
    const { scheduledAt, assignedCloserId } = (await rows(h, deal)).meeting;
    const day = { tenantId: h.tenantId, scheduledFrom: scheduledAt - DAY, scheduledTo: scheduledAt + DAY };
    const counts = () =>
      h.t.run(async (ctx) => ({
        totals: await meetingStatsTotals(ctx, day),
        held: await meetingsByStatus.count(ctx, {
          namespace: h.tenantId,
          bounds: { prefix: [assignedCloserId, "new", "held"] },
        }),
        canceled: await meetingsByStatus.count(ctx, {
          namespace: h.tenantId,
          bounds: { prefix: [assignedCloserId, "new", "canceled"] },
        }),
      }));
    expect(await counts()).toEqual({
      totals: { scheduled: 1, completed: 0, canceled: 1, noShows: 0 },
      held: 0,
      canceled: 1,
    });

    h.clockAt(new Date(Date.now() + 21 * DAY).toISOString());
    await reminder(h, deal, "canceled", "closer");

    expect(await counts()).toEqual({
      totals: { scheduled: 1, completed: 1, canceled: 0, noShows: 0 },
      held: 1,
      canceled: 0,
    });
    const after = await rows(h, deal);
    expect(after.meeting.scheduledAt).toBe(scheduledAt);
    expect(after.meeting.callClassification).toBe("new");
  });
});

it("uses the current Calvana invitation on a Calendly-originated deal when correcting a missed result",async()=>{
  const h=await missedMeetingHarness();
  const deal=await magnusNoShow(h,"mixed-provider-miss");
  await confirmRecording(h,deal.meetingId);
  const id=await h.t.run(async({db})=>{
    const call=(await db.get("meetings",deal.meetingId))!;
    await db.patch("meetings",call._id,{bookingProvider:"calvana",calvanaBookingId:"bkg_return",
      calendlyEventUri:undefined,calendlyInviteeUri:undefined});
    return db.insert("calvanaObjects",{tenantId:call.tenantId,subjectId:"bkg_return",workspaceId:"wsp_test",
      observed:5,applied:5,meetingId:call._id});
  });
  expect((await detail(h,deal.meetingId)).missedResult).toEqual({status:"no_show",canRecord:true});
  await h.t.run(ctx=>ctx.db.patch("calvanaObjects",id,{observed:6}));
  expect((await detail(h,deal.meetingId)).missedResult?.canRecord).toBe(false);
});
