import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { deliveryMetadata } from "./deliveryMetadata";
import { recordBookingFact } from "./bookingFacts";

export { deliveryMetadata } from "./deliveryMetadata";

/** Adoption never replays a historical event or trusts processed=true as proof of success. */
export async function adoptRawDelivery(
  ctx: MutationCtx,
  raw: Doc<"rawWebhookEvents">,
) {
  const metadata = await deliveryMetadata(raw);
  const existing = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_tenantId_and_key", (q) =>
      q.eq("tenantId", raw.tenantId).eq("key", metadata.key),
    )
    .unique();
  if (existing) {
    // Keep one retained payload per logical delivery. An alias must not become
    // another permanently "stuck" event after migration.
    if (
      existing.rawEventId !== raw._id &&
      (await ctx.db.get("rawWebhookEvents", existing.rawEventId))
    ) {
      await ctx.db.patch("rawWebhookEvents", raw._id, {
        processed: true,
        processingReason: "duplicate_delivery",
      });
    }
    return existing;
  }
  await recordBookingFact(ctx, {
    tenantId: raw.tenantId,
    rawEventId: raw._id,
    eventType: raw.eventType,
    eventUri: metadata.eventUri,
    inviteeUri: raw.calendlyEventUri,
    occurredAt: metadata.occurredAt,
    payload: metadata.payload,
  });
  const meeting = metadata.eventUri
    ? await ctx.db
        .query("meetings")
        .withIndex("by_tenantId_and_calendlyEventUri", (q) =>
          q
            .eq("tenantId", raw.tenantId)
            .eq("calendlyEventUri", metadata.eventUri!),
        )
        .unique()
    : null;
  const unsupported = ![
    "invitee.created",
    "invitee.canceled",
    "invitee_no_show.created",
    "invitee_no_show.deleted",
  ].includes(raw.eventType);
  const applied =
    raw.processed && meeting?.calendlyInviteeUri === raw.calendlyEventUri;
  const id = await ctx.db.insert("webhookDeliveries", {
    tenantId: raw.tenantId,
    key: metadata.key,
    occurredAt: metadata.occurredAt,
    eventUri: metadata.eventUri,
    eventType: raw.eventType,
    inviteeUri: raw.calendlyEventUri,
    rawEventId: raw._id,
    receivedAt: raw.receivedAt,
    status: unsupported ? "ignored" : applied ? "applied" : "blocked",
    reason: unsupported
      ? "unsupported_event_type"
      : applied
        ? undefined
        : "legacy_delivery_requires_review",
    generation: 0,
    meetingId: applied ? meeting._id : undefined,
  });
  await ctx.db.patch("rawWebhookEvents", raw._id, {
    occurredAt: metadata.occurredAt,
    processed: Boolean(applied || unsupported),
  });
  return (await ctx.db.get("webhookDeliveries", id))!;
}
