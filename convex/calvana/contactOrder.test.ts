import migrationsTest from "@convex-dev/migrations/test";
import { expect, it, vi } from "vitest";
import { bookingHarness, bookingPayload } from "../../tests/bookingHarness";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { migrations } from "../migrations";
import { HISTORICAL_HOLD, holdKeyFor } from "../pipeline/holdOrder";
import { deliveryMetadata } from "../pipeline/receipts";
import { openCalendlyInvitations } from "./contactOrder";

const baseTime = Date.parse("2026-09-30T12:00:00Z");
const legacyReason = "legacy_delivery_requires_review";
type Seed = {
  status?: Doc<"webhookDeliveries">["status"];
  reason?: string;
  eventType?: string;
  processed?: boolean;
  tenantId?: Id<"tenants">;
  bytes?: number;
};

async function setup() {
  const { t, tenantId } = await bookingHarness();
  migrationsTest.register(t);
  let sequence = 0;
  async function seed(options: Seed = {}) {
    const { status, processed = false, eventType = "invitee.created",
      tenantId: owner = tenantId, bytes = 0 } = options;
    const reason = options.reason ?? (status === "blocked" ? "host_not_linked" : undefined);
    const occurrence = baseTime + sequence++ * 1_000;
    const createdAt = new Date(occurrence).toISOString();
    const booking = bookingPayload(`event-${sequence}`, `person-${sequence}@example.com`);
    const payload = {
      ...booking, created_at: createdAt, event: booking.scheduled_event.uri,
      old_invitee: null, rescheduled: false,
      status: eventType === "invitee.canceled" ? "canceled" : "active",
      tracking: { utm_content: "a".repeat(bytes) },
    };
    const raw = {
      tenantId: owner,
      eventType,
      calendlyEventUri: payload.uri,
      payload: JSON.stringify({ created_at: createdAt, event: eventType, payload }),
      receivedAt: occurrence + 100,
      processed,
    };
    const { key, eventUri, occurredAt } = await deliveryMetadata(raw);
    const holdKey = eventType === "invitee.created" &&
      status !== "ignored" && reason !== legacyReason && reason !== HISTORICAL_HOLD
      ? await holdKeyFor(owner, payload.email) : undefined;

    return t.run(async (ctx) => {
      const rawEventId = await ctx.db.insert("rawWebhookEvents", { ...raw, occurredAt });
      const deliveryId = status ? await ctx.db.insert("webhookDeliveries", {
        tenantId: owner, key, eventType, inviteeUri: payload.uri, eventUri,
        rawEventId, occurredAt, receivedAt: raw.receivedAt, generation: 0,
        status, reason, holdKey,
      }) : undefined;
      return { rawEventId, deliveryId, payload };
    });
  }

  async function assertRollout() {
    await t.mutation(internal.migrations.run, { fn: "migrations:adoptWebhookDeliveryReceipts" });
    await t.mutation(internal.migrations.run, { fn: "migrations:assertWebhookDeliveryReceipts" });
    const [assertion] = await t.run((ctx) => migrations.getStatus(ctx, {
      migrations: [internal.migrations.assertWebhookDeliveryReceipts],
    }));
    expect(assertion?.isDone).toBe(true);
  }

  return { t, tenantId, seed, assertRollout, scan: () => t.run((ctx) => openCalendlyInvitations(ctx, tenantId)) };
}

it("includes queued, failed and legacy blocked invitations for the tenant", async () => {
  const { t, seed, scan } = await setup();
  const queued = await seed({ status: "queued" });
  const failed = await seed({ status: "failed" });
  const legacy = await seed({ status: "blocked", reason: legacyReason, processed: true });
  await seed({ status: "blocked", reason: HISTORICAL_HOLD });
  await seed({ status: "ignored", processed: true });
  await seed({ status: "queued", eventType: "invitee.canceled" });
  const otherTenant = await t.run((ctx) => ctx.db.insert("tenants", {
    businessDayAppliedVersion: 0,
    companyName: "Other tenant",
    contactEmail: "other@example.com",
    workosOrgId: "org_other",
    status: "active",
    inviteExpiresAt: 0,
    createdBy: "test",
  }));
  await seed({ status: "queued", tenantId: otherTenant });
  await seed({ tenantId: otherTenant });

  const result = await scan();
  expect(result.complete).toBe(true);
  expect(result.rows).toHaveLength(3);
  expect(new Set(result.rows.map(({ delivery }) => delivery._id))).toEqual(
    new Set([queued.deliveryId, failed.deliveryId, legacy.deliveryId]),
  );
  expect(result.rows.find(({ delivery }) => delivery._id === legacy.deliveryId)?.payload)
    .toMatchObject({ uri: legacy.payload.uri, email: legacy.payload.email });
});

it("reports incomplete evidence when an open receipt's body is missing", async () => {
  const { t, seed, scan } = await setup();
  const { rawEventId } = await seed({ status: "queued" });
  await t.run((ctx) => ctx.db.delete("rawWebhookEvents", rawEventId));
  expect((await scan()).complete).toBe(false);
});

it("reports incomplete evidence when a receipt points to a different invitation's raw", async () => {
  const { t, seed, scan } = await setup();
  const { deliveryId } = await seed({ status: "queued" });
  const other = await seed({ status: "failed" });
  await t.run((ctx) => ctx.db.patch("webhookDeliveries", deliveryId!, {
    rawEventId: other.rawEventId,
  }));
  expect((await scan()).complete).toBe(false);
});

it("rejects an unprocessed raw with the same key as a different raw's receipt", async () => {
  const { t, seed, scan } = await setup();
  const { rawEventId } = await seed({ status: "queued" });
  await t.run(async (ctx) => {
    const raw = (await ctx.db.get("rawWebhookEvents", rawEventId))!;
    await ctx.db.insert("rawWebhookEvents", {
      tenantId: raw.tenantId, eventType: raw.eventType, calendlyEventUri: raw.calendlyEventUri,
      payload: raw.payload, occurredAt: raw.occurredAt, receivedAt: raw.receivedAt, processed: false,
    });
  });
  expect((await scan()).complete).toBe(false);
});

it("reports incomplete evidence for an orphan processed invitation without a rollout assertion", async () => {
  const { seed, scan } = await setup();
  await seed({ status: "queued" });
  await seed({ processed: true });
  expect((await scan()).complete).toBe(false);
});

it("reports incomplete evidence for an orphan unprocessed invitation even after the rollout assertion", async () => {
  const { seed, assertRollout, scan } = await setup();
  await seed({ status: "queued" });
  await assertRollout();
  expect((await scan()).complete).toBe(true);
  await seed({ processed: false });
  expect((await scan()).complete).toBe(false);
});

it("uses a completed adoption check for settled history and still reads an active processed body", async () => {
  const { seed, assertRollout, scan, t } = await setup();
  await assertRollout();
  for (let i = 0; i < 34; i++) await seed({ status: "applied", processed: true });
  const legacy = await seed({ status: "blocked", reason: legacyReason, processed: true });
  expect(await scan()).toMatchObject({
    complete: true, rows: [{ delivery: { _id: legacy.deliveryId }, payload: { email: legacy.payload.email } }],
  });
  await t.run(({ db }) => db.patch("rawWebhookEvents", legacy.rawEventId, { occurredAt: 0 }));
  expect((await scan()).complete).toBe(false);
});

it.each(["invitee", "event", "type", "clock", "key"] as const)(
  "rejects a mismatched %s on a retained Calendly invitation",
  async (field) => {
    const { t, seed, scan } = await setup();
    const { deliveryId, rawEventId } = await seed({ status: "blocked" });
    await t.run(async ({ db }) => {
      if (field === "clock") return db.patch("webhookDeliveries", deliveryId!, { receivedAt: 1 });
      if (field === "key") return db.patch("webhookDeliveries", deliveryId!, { key: "unrelated" });
      const raw = (await db.get("rawWebhookEvents", rawEventId))!;
      const envelope = JSON.parse(raw.payload);
      if (field === "invitee") envelope.payload.uri += "/changed";
      if (field === "event") envelope.payload.event += "/changed";
      if (field === "type") envelope.event = "invitee.canceled";
      await db.patch("rawWebhookEvents", rawEventId, { payload: JSON.stringify(envelope) });
    });
    expect(await scan()).toEqual({ complete: false, rows: [] });
  },
);

it("accepts 32 open receipts and reports an overflow across delivery statuses", async () => {
  const { seed, assertRollout, scan } = await setup();
  const statuses = ["queued", "failed", "blocked"] as const;
  for (let i = 0; i < 32; i++) {
    await seed({ status: statuses[i % statuses.length] });
  }
  await assertRollout();
  const atLimit = await scan();
  expect(atLimit.complete).toBe(true);
  expect(atLimit.rows).toHaveLength(32);
  await seed({ status: "failed" });
  expect((await scan()).complete).toBe(false);
});

it("counts unprocessed orphans and active processed invitations together before fetching more bodies", async () => {
  const { seed, t, tenantId, assertRollout } = await setup();
  await assertRollout();
  for (let i = 0; i < 20; i++) {
    await seed({ status: "blocked", processed: true });
    await seed({ processed: false });
  }
  await t.run(async ctx => {
    const get = vi.spyOn(ctx.db, "get");
    expect(await openCalendlyInvitations(ctx, tenantId)).toEqual({ complete: false, rows: [] });
    expect(get).not.toHaveBeenCalledWith("rawWebhookEvents", expect.anything());
  });
});

it("includes raw payloads in the shared one MiB budget", async () => {
  const { seed, scan } = await setup();
  await seed({ status: "queued", bytes: 400 * 1024 });
  expect((await scan()).complete).toBe(true);
  await seed({ status: "failed", bytes: 650 * 1024 });
  expect((await scan()).complete).toBe(false);
});
