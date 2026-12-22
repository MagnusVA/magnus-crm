/**
 * Calendly's facts move the deal through the stage machine from PR 8
 * (docs/plans/phase-5-deal-status.md §4.3, §4.4, §4.7): a no-show or a
 * cancellation closes it lost by the system, a withdrawn no-show reopens it
 * at Booked, and a flip between the two changes the reason in place with a
 * deal event, so the booking history still reads where the deal is. The
 * deal stores no status (PR 9); its stage, loss and tasks name the one PR 7
 * would have written.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { internal } from "../_generated/api";
import { reconcileBookingFact } from "./bookingFacts";
import type { Id } from "../_generated/dataModel";
import {
  crmLinkTracking,
  inviteePayload,
  missedMeetingHarness,
  type MissedMeetingHarness,
} from "../../tests/missedMeetingFixtures";
import { legacyStatus, loadPendingRescheduleLink } from "../opportunities/dealState";
import type { OpportunityStatus } from "../opportunities/stages";
import { dealEvents } from "../../tests/stageMachineFixtures";

afterEach(() => vi.useRealTimers());

const ORIGINAL = { key: "original", start: "2026-10-06T15:00:00Z" };
const BOOKED_AT = "2026-10-02T10:00:00Z";
const NO_SHOW_AT = "2026-10-06T16:00:00Z";
const WITHDRAWN_AT = "2026-10-06T16:30:00Z";
const CANCELED_AT = "2026-10-06T17:00:00Z";

/** The deal stores no status, and its stage, loss and tasks name PR 7's `status`. */
async function expectPr7Status(
  h: MissedMeetingHarness,
  opportunityId: Id<"opportunities">,
  status: OpportunityStatus,
) {
  const { deal, links } = await h.t.run(async (ctx) => ({
    deal: (await ctx.db.get("opportunities", opportunityId))!,
    links: (await loadPendingRescheduleLink(ctx, opportunityId)).count,
  }));
  expect(legacyStatus(deal, { hasPendingRescheduleLink: links > 0 })).toBe(status);
}

async function moves(h: MissedMeetingHarness, opportunityId: Id<"opportunities">) {
  const events = await h.t.run((ctx) => dealEvents(ctx, h.tenantId, opportunityId));
  return events.filter((event) => event.eventType !== "opportunity.created");
}

async function queueNoShow(
  h: MissedMeetingHarness,
  eventType: "invitee_no_show.created" | "invitee_no_show.deleted",
) {
  const payload = inviteePayload(ORIGINAL);
  h.clockAt(WITHDRAWN_AT);
  vi.setSystemTime(Date.now() + 1_000);
  const rawEventId = await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId,
    calendlyEventUri: payload.uri,
    eventType,
    payload: JSON.stringify({ created_at: WITHDRAWN_AT, event: eventType, payload }),
  });
  if (!rawEventId) throw new Error("Expected a new no-show delivery");
  const receipt = await h.t.run((ctx) =>
    ctx.db.query("webhookDeliveries")
      .withIndex("by_rawEventId", (q) => q.eq("rawEventId", rawEventId))
      .unique(),
  );
  if (receipt?.status !== "queued") throw new Error("Expected an unprocessed no-show delivery");
  return receipt;
}

describe("a Calendly fact on the deal's current booking", () => {
  it("closes a Booked deal lost by the system on a no-show", async () => {
    const h = await missedMeetingHarness();
    const { opportunityId } = await h.book(ORIGINAL, BOOKED_AT);

    await h.deliver("invitee_no_show.created", ORIGINAL, NO_SHOW_AT);

    const deal = await h.deal(opportunityId);
    expect(deal).toMatchObject({
      stage: "closed",
      outcome: "lost",
      lostReason: "no_show",
      lostAt: Date.parse(NO_SHOW_AT),
    });
    expect(await h.meeting("original")).toMatchObject({ noShowMarkedAt: Date.parse(NO_SHOW_AT) });
    expect(deal?.lostByUserId).toBeUndefined();
    expect(deal).not.toHaveProperty("noShowAt");
    expect(await moves(h, opportunityId)).toEqual([
      {
        eventType: "opportunity.marked_lost",
        fromStatus: "booked",
        toStatus: "closed",
        reason: "no_show",
        metadata: { fromOutcome: "open", toOutcome: "lost" },
      },
    ]);
    await expectPr7Status(h, opportunityId, "no_show");
  });

  it("closes a Booked deal lost by the system on a cancellation", async () => {
    const h = await missedMeetingHarness();
    const { opportunityId } = await h.book(ORIGINAL, BOOKED_AT);

    await h.deliver("invitee.canceled", { ...ORIGINAL, canceled: {} }, "2026-10-04T09:00:00Z");

    expect(await h.deal(opportunityId)).toMatchObject({
      stage: "closed",
      outcome: "lost",
      lostReason: "canceled",
      lostAt: Date.parse("2026-10-04T09:00:00Z"),
      cancellationReason: "Schedule conflict",
    });
    expect(await h.deal(opportunityId)).not.toHaveProperty("canceledAt");
    expect(await h.meeting("original")).toMatchObject({ canceledAt: Date.parse("2026-10-04T09:00:00Z") });
    expect((await moves(h, opportunityId)).map((event) => [event.eventType, event.reason])).toEqual([
      ["opportunity.marked_lost", "canceled"],
    ]);
    await expectPr7Status(h, opportunityId, "canceled");
  });

  it.each([
    {
      eventType: "invitee.canceled",
      status: "canceled",
      occurredAt: "2026-10-08T09:00:00Z",
      canceled: {},
    },
    {
      eventType: "invitee_no_show.created",
      status: "no_show",
      occurredAt: "2026-10-09T16:00:00Z",
    },
  ] as const)("closes the deal when $eventType follows a held first call", async ({
    eventType, status, occurredAt, ...cancellation
  }) => {
    const h = await missedMeetingHarness();
    const { opportunityId, meetingId } = await h.book(ORIGINAL, BOOKED_AT);
    const heldAt = "2026-10-06T15:40:00Z";
    h.clockAt(heldAt);
    const linkId = await h.closerActions.schedulingLink(opportunityId, meetingId);
    const followUp = {
      key: "follow-up",
      start: "2026-10-09T15:00:00Z",
      tracking: crmLinkTracking("follow_up", opportunityId, linkId),
    };
    const booking = await h.book(followUp, "2026-10-07T10:00:00Z");
    expect(booking.opportunityId).toBe(opportunityId);
    expect(await h.deal(opportunityId)).toMatchObject({ stage: "booked", outcome: "open" });
    expect(await h.followUps(opportunityId)).toMatchObject([{ _id: linkId, status: "booked" }]);
    expect(await h.meeting(followUp.key)).toMatchObject({ status: "scheduled" });

    await h.deliver(eventType, { ...followUp, ...cancellation }, occurredAt);

    expect(await h.meeting(followUp.key)).toMatchObject({ status });
    expect(await h.meeting(ORIGINAL.key)).toMatchObject({
      status: "held",
      heldMarkedAt: Date.parse(heldAt),
    });
    expect(await h.deal(opportunityId)).toMatchObject({
      stage: "closed",
      outcome: "lost",
      lostReason: status,
      lostAt: Date.parse(occurredAt),
    });
  });

  it.each([
    {
      name: "the withdrawal worker",
      worker: "invitee_no_show.deleted",
      arrivals: ["invitee_no_show.deleted"],
    },
    {
      name: "the tied no-show worker after an earlier withdrawal receipt",
      worker: "invitee_no_show.created",
      arrivals: ["invitee_no_show.deleted", "invitee_no_show.created"],
    },
    {
      name: "the tied no-show worker after a later withdrawal receipt",
      worker: "invitee_no_show.created",
      arrivals: ["invitee_no_show.created", "invitee_no_show.deleted"],
    },
  ] as const)("reopens the deal at Booked through $name", async ({ worker, arrivals }) => {
    const h = await missedMeetingHarness();
    const { opportunityId, meetingId } = await h.book(ORIGINAL, BOOKED_AT);
    await h.deliver("invitee_no_show.created", ORIGINAL, NO_SHOW_AT);
    expect(await h.meeting(ORIGINAL.key)).toMatchObject({ status: "no_show" });
    const settlements = () => h.t.run((ctx) => ctx.db.query("bookingSettlements").take(8));
    expect(await settlements()).toMatchObject([{ kind: "created", meetingId }]);

    // Let both receipts record their facts before choosing the worker that reconciles them.
    const receipts = [];
    for (const eventType of arrivals) receipts.push(await queueNoShow(h, eventType));
    const withdrawal = receipts.find((row) => row.eventType === "invitee_no_show.deleted")!;
    const executing = receipts.find((row) => row.eventType === worker)!;
    await h.t.mutation(internal.pipeline.processor.processRawEvent, {
      rawEventId: executing.rawEventId,
      generation: executing.generation,
    });

    const deal = await h.deal(opportunityId);
    expect(deal).toMatchObject({ stage: "booked", outcome: "open" });
    expect([deal?.lostReason, deal?.lostAt]).toEqual([undefined, undefined]);
    const meeting = await h.meeting(ORIGINAL.key);
    expect(meeting?.status).toBe("scheduled");
    expect(meeting?.noShowMarkedAt).toBeUndefined();
    expect((await moves(h, opportunityId)).at(-1)).toEqual({
      eventType: "opportunity.stage_changed",
      fromStatus: "closed",
      toStatus: "booked",
      reason: undefined,
      metadata: { fromOutcome: "lost", toOutcome: "open" },
    });
    await expectPr7Status(h, opportunityId, "scheduled");

    expect((await h.facts())[ORIGINAL.key]).toMatchObject({
      noShow: false,
      noShowAt: Date.parse(WITHDRAWN_AT),
      noShowRawEventId: withdrawal.rawEventId,
    });
    const afterWithdrawal = await settlements();
    expect(afterWithdrawal).toHaveLength(2);
    const reversion = afterWithdrawal.find((row) => row.kind === "no_show_reverted")!;
    expect(reversion).toMatchObject({
      tenantId: h.tenantId,
      provider: "calendly",
      meetingId,
      opportunityId,
      leadId: deal?.leadId,
      source: {
        receiptId: withdrawal._id,
        generation: withdrawal.generation,
        occurredAt: withdrawal.occurredAt,
        receivedAt: withdrawal.receivedAt,
        insertedAt: withdrawal._creationTime,
      },
      executingDeliveryId: executing._id,
      executingGeneration: executing.generation,
    });
    const event = await h.t.run((ctx) => ctx.db.get("domainEvents", reversion.eventId));
    expect(event).toMatchObject({
      _creationTime: reversion.eventInsertedAt,
      entityId: meetingId,
      eventType: "meeting.no_show_reverted",
      fromStatus: "no_show",
      toStatus: "scheduled",
      occurredAt: Date.parse(WITHDRAWN_AT),
    });

    await h.deliver("invitee_no_show.deleted", ORIGINAL, WITHDRAWN_AT);
    await h.deliver("invitee_no_show.deleted", ORIGINAL, "2026-10-06T16:45:00Z");
    expect(await settlements()).toEqual(afterWithdrawal);
  });

  it("keeps the canonical withdrawal receipt when a legacy duplicate is processed first", async () => {
    const h = await missedMeetingHarness();
    const { meetingId } = await h.book(ORIGINAL, BOOKED_AT);
    await h.deliver("invitee_no_show.created", ORIGINAL, NO_SHOW_AT);
    const removal = await queueNoShow(h, "invitee_no_show.deleted");
    const alias = await h.t.run(async ({ db }) => {
      const raw = (await db.get("rawWebhookEvents", removal.rawEventId))!;
      return db.insert("rawWebhookEvents", {
        tenantId: h.tenantId, calendlyEventUri: raw.calendlyEventUri,
        eventType: raw.eventType, payload: raw.payload,
        receivedAt: raw.receivedAt + 1, processed: false,
      });
    });
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: alias });
    expect(await h.meeting(ORIGINAL.key)).toMatchObject({ status: "scheduled" });
    expect((await h.facts())[ORIGINAL.key].noShowRawEventId).toBe(removal.rawEventId);
    const rows = await h.t.run(({ db }) => db.query("bookingSettlements").take(3));
    expect(rows).toMatchObject([{ kind: "created" }, {
      kind: "no_show_reverted", meetingId, source: { receiptId: removal._id },
    }]);
    expect(rows[1].executingDeliveryId).toBeUndefined();
  });

  it.each(["legacy", "missing raw", "other tenant", "different invitee", "ambiguous", "low budget"] as const)(
    "preserves a real withdrawal without inventing evidence (%s)", async (gap) => {
      const h = await missedMeetingHarness();
      await h.book(ORIGINAL, BOOKED_AT);
      await h.deliver("invitee_no_show.created", ORIGINAL, NO_SHOW_AT);
      const removal = await queueNoShow(h, "invitee_no_show.deleted");
      const trigger = await queueNoShow(h, "invitee_no_show.created");
      await h.t.run(async (ctx) => {
        const fact = (await ctx.db.query("calendlyBookingFacts").unique())!;
        if (gap === "legacy") {
          await ctx.db.patch("calendlyBookingFacts", fact._id, { noShowRawEventId: undefined });
        } else if (gap === "missing raw") {
          await ctx.db.delete("rawWebhookEvents", removal.rawEventId);
        } else if (gap === "other tenant") {
          const tenantId = await ctx.db.insert("tenants", {
            companyName: "Other", contactEmail: "other@example.com", workosOrgId: "org_other",
            status: "active", inviteExpiresAt: 0, createdBy: "test",
          });
          await ctx.db.patch("webhookDeliveries", removal._id, { tenantId });
        } else if (gap === "different invitee") {
          await ctx.db.patch("webhookDeliveries", removal._id, { inviteeUri: "other" });
        } else if (gap === "ambiguous") {
          const { _id, _creationTime, ...duplicate } = removal;
          await ctx.db.insert("webhookDeliveries", duplicate);
        }
        const metrics = await ctx.meta.getTransactionMetrics();
        if (gap === "low budget") vi.spyOn(ctx.meta, "getTransactionMetrics").mockResolvedValue({
          ...metrics, documentsWritten: { used: 8100, remaining: 92 },
        });
        await reconcileBookingFact(ctx, h.tenantId, fact.eventUri, fact.inviteeUri, trigger);
      });
      expect(await h.meeting(ORIGINAL.key)).toMatchObject({ status: "scheduled" });
      const rows = await h.t.run((ctx) => ctx.db.query("bookingSettlements").take(3));
      if (gap === "low budget") {
        expect(rows).toMatchObject([{ kind: "created" }]);
      } else {
        expect(rows).toMatchObject([{ kind: "created" }, {
          kind: "no_show_reverted", executingDeliveryId: trigger._id,
        }]);
        expect(rows[1].source).toBeUndefined();
      }
    },
  );

  it("changes the reason in place when a cancellation follows the no-show, with a closed -> closed event", async () => {
    const h = await missedMeetingHarness();
    const { opportunityId } = await h.book(ORIGINAL, BOOKED_AT);
    await h.deliver("invitee_no_show.created", ORIGINAL, NO_SHOW_AT);

    await h.deliver("invitee.canceled", { ...ORIGINAL, canceled: {} }, CANCELED_AT);

    const deal = await h.deal(opportunityId);
    expect(deal).toMatchObject({
      stage: "closed",
      outcome: "lost",
      lostReason: "canceled",
      lostAt: Date.parse(CANCELED_AT),
      cancellationReason: "Schedule conflict",
    });
    // The meeting clears its no-show time, and the deal activity moves.
    expect(await h.meeting("original")).toMatchObject({
      canceledAt: Date.parse(CANCELED_AT),
    });
    expect((await h.meeting("original"))?.noShowMarkedAt).toBeUndefined();
    expect(deal?.updatedAt).toBeGreaterThanOrEqual(Date.parse(CANCELED_AT));
    expect((await moves(h, opportunityId)).at(-1)).toEqual({
      eventType: "opportunity.stage_changed",
      fromStatus: "closed",
      toStatus: "closed",
      reason: "canceled",
      metadata: { fromOutcome: "lost", toOutcome: "lost" },
    });
    await expectPr7Status(h, opportunityId, "canceled");
  });
});

describe("a late booking after Calendly's flip", () => {
  const LATE = { key: "late", start: "2026-10-09T15:00:00Z" };
  // Calendly created the booking before the no-show; it is processed after the flip.
  const LATE_BOOKED_AT = "2026-10-05T10:00:00Z";

  /** The deal's history as PR 7 left it: the no-show recorded as an old status event. */
  async function noShowBeforePr8(h: MissedMeetingHarness) {
    const { opportunityId } = await h.book(ORIGINAL, BOOKED_AT);
    await h.deliver("invitee_no_show.created", ORIGINAL, NO_SHOW_AT);
    await h.t.run(async (ctx) => {
      const events = await ctx.db
        .query("domainEvents")
        .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
          q.eq("tenantId", h.tenantId).eq("entityType", "opportunity").eq("entityId", opportunityId),
        )
        .take(10);
      const loss = events.find((event) => event.eventType === "opportunity.marked_lost")!;
      await ctx.db.patch("domainEvents", loss._id, {
        eventType: "opportunity.status_changed",
        fromStatus: "scheduled",
        toStatus: "no_show",
        reason: undefined,
        metadata: undefined,
      });
    });
    await h.deliver("invitee.canceled", { ...ORIGINAL, canceled: {} }, CANCELED_AT);
    return opportunityId;
  }

  it("isn't held: the flip's deal event carries the history to where the deal is", async () => {
    const h = await missedMeetingHarness();
    const opportunityId = await noShowBeforePr8(h);

    await h.deliver("invitee.created", LATE, LATE_BOOKED_AT);

    const receipt = await h.receipt("invitee.created", "late");
    expect(receipt).toMatchObject({ status: "applied" });
    // The deal was Booked when the late booking happened, out of its reach.
    expect(receipt.opportunityId).not.toBe(opportunityId);
  });

  it("would be held without that event, as the history then ends at the no-show", async () => {
    const h = await missedMeetingHarness();
    const opportunityId = await noShowBeforePr8(h);
    await h.t.run(async (ctx) => {
      const events = await ctx.db
        .query("domainEvents")
        .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
          q.eq("tenantId", h.tenantId).eq("entityType", "opportunity").eq("entityId", opportunityId),
        )
        .take(10);
      const flip = events.find(
        (event) => event.fromStatus === "closed" && event.toStatus === "closed",
      )!;
      await ctx.db.delete("domainEvents", flip._id);
    });

    await h.deliver("invitee.created", LATE, LATE_BOOKED_AT);

    expect(await h.receipt("invitee.created", "late")).toMatchObject({
      status: "blocked",
      reason: "historical_booking_requires_review",
    });
  });
});
