import type { Doc } from "../_generated/dataModel";
import { getString, isRecord } from "../lib/payloadExtraction";

export async function deliveryMetadata(
  raw: Pick<
    Doc<"rawWebhookEvents">,
    "payload" | "eventType" | "calendlyEventUri" | "receivedAt"
  >,
) {
  let envelope: unknown;
  try {
    envelope = JSON.parse(raw.payload);
  } catch {
    envelope = null;
  }
  const timestamp = isRecord(envelope)
    ? getString(envelope, "created_at")
    : undefined;
  const parsed = timestamp ? Date.parse(timestamp) : NaN;
  const occurredAt = Number.isFinite(parsed) ? parsed : raw.receivedAt;
  const payload =
    isRecord(envelope) && isRecord(envelope.payload) ? envelope.payload : null;
  const scheduled =
    payload && isRecord(payload.scheduled_event)
      ? payload.scheduled_event
      : null;
  const eventUri =
    (scheduled ? getString(scheduled, "uri") : undefined) ??
    (payload ? getString(payload, "event") : undefined);
  const immutable =
    raw.eventType === "invitee.created" || raw.eventType === "invitee.canceled";
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        raw.eventType,
        raw.calendlyEventUri,
        immutable ? null : (timestamp ?? raw.payload),
      ]),
    ),
  );
  const key = Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const eventType = isRecord(envelope) ? getString(envelope, "event") : undefined;
  return { key, occurredAt, payload, eventUri, eventType };
}

/** Match a retained invitation or no-show withdrawal to its own delivery. */
export async function verifiedDelivery(
  raw: Doc<"rawWebhookEvents">,
  delivery: Doc<"webhookDeliveries">,
  expected: "invitee.created" | "invitee_no_show.deleted",
) {
  if (raw.tenantId !== delivery.tenantId || raw.eventType !== expected ||
      delivery.eventType !== raw.eventType || raw._id !== delivery.rawEventId ||
      raw.calendlyEventUri !== delivery.inviteeUri || raw.receivedAt !== delivery.receivedAt ||
      (raw.occurredAt !== undefined && raw.occurredAt !== delivery.occurredAt)) return;
  const { payload, key, occurredAt, eventUri, eventType } = await deliveryMetadata(raw);
  if (!payload || eventType !== expected || key !== delivery.key || occurredAt !== delivery.occurredAt ||
      !eventUri || eventUri !== delivery.eventUri || payload.uri !== delivery.inviteeUri ||
      (expected === "invitee.created" && (!isRecord(payload.scheduled_event) || payload.scheduled_event.uri !== eventUri)) ||
      (payload.event !== undefined && payload.event !== eventUri)) return;
  return payload;
}
