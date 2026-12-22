import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { verifiedDelivery } from "./deliveryMetadata";

type Delivery = Doc<"webhookDeliveries">;
type Effect = Pick<Doc<"bookingSettlements">,
  "tenantId" | "meetingId" | "opportunityId" | "leadId" | "eventId"
>;

type Evidence =
  | {
      provider: "calvana";
      kind: "created" | "restored";
      receipt: Doc<"calvanaReceipts">;
      workspaceId: string;
      bookingId: string;
    }
  | {
      provider: "calendly";
      kind: "created";
      delivery: Delivery | null;
      raw: Doc<"rawWebhookEvents">;
      inviteeUri: string;
      eventUri: string;
    }
  | {
      provider: "calendly";
      kind: "no_show_reverted";
      fact: Doc<"calendlyBookingFacts">;
      executing?: Delivery;
    };

function receiptTimes(row: Delivery | Doc<"calvanaReceipts">) {
  return { occurredAt: row.occurredAt, receivedAt: row.receivedAt, insertedAt: row._creationTime };
}

async function sourceFor(ctx: MutationCtx, tenantId: Effect["tenantId"], evidence: Evidence) {
  if (evidence.provider === "calvana") {
    const { receipt, workspaceId, bookingId } = evidence;
    if (receipt.tenantId !== tenantId || receipt.workspaceId !== workspaceId ||
        receipt.subjectId !== bookingId) return;
    if (receipt.baseline) {
      if (receipt.type !== "booking.snapshot") return;
    } else if (receipt.type !== "booking.restored") {
      if (evidence.kind === "restored" ||
          !["booking.created", "booking.rescheduled", "booking.brought_forward"].includes(receipt.type)) return;
    }
    return {
      receiptId: receipt._id, workspaceId, revision: receipt.revision, ...receiptTimes(receipt),
    };
  }

  // Ingestion updates the winning fact before Workpool schedules processing.
  // A different worker can reconcile it before its own worker gets a turn.
  let delivery: Delivery | null;
  let raw: Doc<"rawWebhookEvents"> | null;
  if (evidence.kind === "created") {
    ({ raw, delivery } = evidence);
    if (!delivery || delivery.eventType !== "invitee.created" ||
        delivery.inviteeUri !== evidence.inviteeUri || delivery.eventUri !== evidence.eventUri) return;
  } else {
    const { fact } = evidence;
    const id = fact.noShowRawEventId;
    if (!id || fact.tenantId !== tenantId || fact.noShow !== false) return;
    const matches = await ctx.db.query("webhookDeliveries")
      .withIndex("by_rawEventId", (q) => q.eq("rawEventId", id)).take(2);
    if (matches.length !== 1) return;
    delivery = matches[0];
    if (delivery.tenantId !== tenantId || delivery.eventType !== "invitee_no_show.deleted" ||
        delivery.inviteeUri !== fact.inviteeUri || delivery.eventUri !== fact.eventUri ||
        delivery.occurredAt !== fact.noShowAt) return;
    raw = await ctx.db.get("rawWebhookEvents", id);
  }
  if (!raw || delivery.tenantId !== tenantId || !await verifiedDelivery(raw, delivery,
    evidence.kind === "created" ? "invitee.created" : "invitee_no_show.deleted")) return;
  return { receiptId: delivery._id, generation: delivery.generation, ...receiptTimes(delivery) };
}

/** Capture only an actual provider slot or return to the schedule, in the
 * mutation which emits the event. No personal values or mutable copies of
 * the receipt. This is positive evidence only, never a coverage guarantee. */
export async function recordBookingSettlement(ctx: MutationCtx, effect: Effect, evidence: Evidence) {
  // Preserve room for the rest of a reviewed chain and its receipt updates.
  // A withdrawal may need an extra raw document (up to 1 MiB).
  const room = await ctx.meta.getTransactionMetrics();
  if (room.bytesRead.remaining < 6 * 1024 * 1024 || room.bytesWritten.remaining < 1024 * 1024 ||
      room.documentsRead.remaining < 1000 || room.documentsWritten.remaining < 100 ||
      room.databaseQueries.remaining < 350) return;
  const event = await ctx.db.get("domainEvents", effect.eventId);
  if (!event || event.tenantId !== effect.tenantId || event.entityType !== "meeting" ||
      event.entityId !== effect.meetingId || event.eventType !== `meeting.${evidence.kind}` ||
      event.leadId !== effect.leadId) return;

  let executing: Delivery | undefined;
  if (evidence.kind === "no_show_reverted") {
    const { fact, executing: worker } = evidence;
    if (worker?.tenantId === effect.tenantId && worker.eventUri === fact.eventUri &&
        worker.inviteeUri === fact.inviteeUri) executing = worker;
  }
  await ctx.db.insert("bookingSettlements", {
    ...effect,
    kind: evidence.kind,
    provider: evidence.provider,
    eventInsertedAt: event._creationTime,
    source: await sourceFor(ctx, effect.tenantId, evidence),
    executingDeliveryId: executing?._id,
    executingGeneration: executing?.generation,
  });
}
