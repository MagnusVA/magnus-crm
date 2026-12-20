import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { sha256Hex } from "../lib/secretBox";
import type { CalvanaEvent } from "./events";

type BookingEvent = Extract<CalvanaEvent, { kind: "booking" }>;
type Command = Doc<"bookingCommands">;

export const expectedEvent: Record<string, string> = {
  create: "booking.created",
  reschedule: "booking.rescheduled",
  change_host: "booking.host_changed",
  cancel: "booking.cancelled",
  confirm: "booking.confirmed",
};

export function createLock(calendar: string, email: string) {
  return calendar + ":" + email.trim().toLowerCase();
}

export function matchesCommand(command: Command, event: BookingEvent) {
  const b = event.booking;
  return (
    command.provider === "calvana" &&
    command.state !== "failed" &&
    !!command.keyId &&
    event.actor?.apiKeyId === command.keyId &&
    expectedEvent[command.operation] === event.type &&
    (!command.eventId || command.eventId === event.id) &&
    (!command.providerBookingId || b.id === command.providerBookingId) &&
    (!command.calendarId || b.calendar?.id === command.calendarId) &&
    (!command.formId || b.form?.id === command.formId) &&
    (!command.hostId || b.host?.id === command.hostId) &&
    (command.start === undefined || command.start === b.startAt)
  );
}

// Calling the API and receiving the event are independent. Only a response ID
// with the expected actor and transition proves which create a webhook is for.
// The contact hash can *delay* attribution. It can never grant it.
export async function correlate(ctx: MutationCtx, row: Doc<"calvanaReceipts">, event: BookingEvent) {
  if (!event.actor?.apiKeyId) return;
  const { tenantId } = row;
  const b = event.booking;
  const entries = await ctx.db
    .query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("providerBookingId", b.id),
    )
    .order("desc")
    .take(50);
  const match = entries.find((c) => matchesCommand(c, event));
  if (match && (match.state === "sent" || match.operation !== "create")) {
    if (match.expectedRevision !== undefined && match.expectedRevision >= event.revision) return;
    await ctx.db.patch("bookingCommands", match._id, {
      state: "sent",
      eventId: event.id,
      request: undefined,
      error: undefined,
      updatedAt: Date.now(),
    });
    return { command: match };
  }
  if (event.type !== "booking.created") return;
  let tentative = match;
  if (!tentative && b.prospect?.email && b.calendar) {
    const lock = await sha256Hex(tenantId + ":" + createLock(b.calendar.id, b.prospect.email));
    const busy = await ctx.db
      .query("bookingCommands")
      .withIndex("by_tenantId_and_lock_and_createdAt", (q) => q.eq("tenantId", tenantId).eq("lock", lock))
      .order("desc")
      .take(10);
    tentative = busy.find(
      (c) => (c.state === "sending" || c.state === "uncertain") && matchesCommand(c, event),
    );
  }
  if (tentative) {
    await ctx.db.patch("calvanaReceipts", row._id, {
      state: "held",
      waitingFor: tentative._id,
      reason: "Waiting for Calvana to confirm the booking request.",
    });
    return { waiting: true };
  }
}
