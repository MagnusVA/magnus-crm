import { z } from "zod";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { issuedWhileSelected } from "../lib/bookingProvider";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { getString, isRecord } from "../lib/payloadExtraction";
import { open } from "./api";
import type { crmMatches } from "./appointmentReview";
import { retainedCreation } from "./contactAnswers";
import { parseCalvanaEvent, receiptOccurredAt, type CalvanaBooking } from "./events";
import { invitationReads, retainedInvitation } from "./sameTime";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type Projection = Doc<"calvanaObjects">;
type Read = ReturnType<typeof invitationReads>;
type People = Awaited<ReturnType<typeof crmMatches>>;
type Match = "same" | "different" | "unknown";

function compareValue(a: string | undefined, b: string | undefined): Match {
  if (!a || !b) return "unknown";
  return a === b ? "same" : "different";
}

function invitationName(value: unknown, maxLength = 301) {
  if (typeof value !== "string" || value.length > maxLength) return undefined;
  return value.normalize("NFC").trim().replace(/\s+/g, " ") || undefined;
}

const invitationEmailShape = z.email();
function invitationEmail(value: unknown) {
  if (typeof value !== "string" || value.length > 254) return undefined;
  const email = normalizeEmail(value);
  return email && invitationEmailShape.safeParse(email).success && !isPlaceholderEmail(email) ? email : undefined;
}

function invitationPhone(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const phone = value.trim();
  if (!/^\+[1-9](?:\d|[-.\p{Zs}]+(?=\d|\()|\(\d+\))*$/u.test(phone)) return undefined;
  const normalized = normalizePhone(phone);
  return normalized === `+${phone.replace(/\D/g, "")}` ? normalized : undefined;
}

function calendlyInvitationPhone(original: Record<string, unknown>, saved: Doc<"meetingFormResponses">[]) {
  const questions = original.questions_and_answers;
  if (questions !== undefined && !Array.isArray(questions)) return undefined;
  const phoneAnswers = (questions ?? []).filter(item => isRecord(item) && getString(item, "question")?.trim() === "Phone");
  const phoneRows = saved.filter(row => row.questionLabelSnapshot.trim() === "Phone");
  const rawReminder = original.text_reminder_number;
  const reminder = invitationPhone(rawReminder);
  if (rawReminder != null && !reminder) return undefined;
  if (!phoneAnswers.length && !phoneRows.length) return reminder ? { value: reminder, source: "reminder" as const } : undefined;
  if (phoneAnswers.length !== 1 || phoneRows.length !== 1) return undefined;
  const answer = getString(phoneAnswers[0], "answer")?.trim();
  if (phoneRows[0].questionLabelSnapshot !== "Phone" || phoneRows[0].answerText !== answer) return undefined;
  const value = invitationPhone(answer);
  return value && (!reminder || value === reminder) ? { value, source: "answer" as const } : undefined;
}

function compareFields(
  contact: Record<string, unknown>, original: Record<string, unknown>,
  profileName: string | undefined, saved: Doc<"meetingFormResponses">[],
) {
  const first = invitationName(contact.first_name, 150);
  const last = invitationName(contact.last_name, 150);
  const originalName = invitationName(original.name);
  const fromEmail = invitationEmail(contact.email);
  const toEmail = invitationEmail(original.email);
  const email = compareValue(fromEmail, toEmail);
  const priorPhone = calendlyInvitationPhone(original, saved);
  const phone = compareValue(invitationPhone(contact.phone), priorPhone?.value);
  return {
    status: "compared" as const,
    name: compareValue(first && last ? `${first} ${last}` : undefined, originalName),
    profileName: compareValue(invitationName(profileName), originalName),
    email: email === "different" && fromEmail?.split("@")[0] === toEmail?.split("@")[0] ? "username" as const : email,
    phone,
    ...(phone !== "unknown" && priorPhone ? { phoneSource: priorPhone.source } : {}),
  };
}

type Detail =
  | "limit" | "projection" | "creation" | "selection" | "bookingHistory" | "bookingUpdate"
  | "contactChange" | "slotChange" | "linked" | "formHistory" | "formUpdate" | "formContact"
  | "formRoute" | "formStatus" | "formOrder" | "candidate" | "event" | "record" | "delivery" | "slot" | "answers";
type Unavailable = { status: "unavailable"; reason: "calvana" | "candidate" | "calendly"; detail: Detail };
type Comparison = (ReturnType<typeof compareFields> & { resumed?: true }) | Unavailable;

// Revisions can skip. Check each retained row against its own sealed event,
// including the last update observed on each of the two independent queues.
async function pendingEvent(conn: Connection, row: Receipt) {
  if (!row.body || row.baseline || row.fromLog === undefined || row.workspaceId !== conn.workspaceId ||
      row.protectedDelivery || row.waitingFor || row.proposal || row.meetingId) return;
  const raw = JSON.parse(await open(conn, "event:" + row.eventId, row.body));
  const event = parseCalvanaEvent(raw);
  if (event.test || event.id !== row.eventId || event.type !== row.type || event.workspaceId !== row.workspaceId ||
      event.subjectId !== row.subjectId || event.revision !== row.revision || receiptOccurredAt(event) !== row.occurredAt) return;
  return { event, object: raw.data.object as Record<string, unknown> };
}

async function waitingForm(
  ctx: QueryCtx, conn: Connection, read: Read, form: Projection, b: CalvanaBooking,
): Promise<{ resumed: boolean } | Detail> {
  const rows = await read.rows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", q => q.eq("tenantId", conn.tenantId)
      .eq("subjectId", form.subjectId).gt("revision", form.applied)), 16);
  if (read.state.capped || rows.length < 2 || rows.at(-1)?.revision !== form.observed ||
      rows[0].state !== "held" || rows[0].reason !== "phone_match_new_email") return "formHistory";
  let abandonedAt: number | undefined;
  for (const [i, row] of rows.entries()) {
    if (i && (row.state !== "pending" || row.revision === rows[i - 1].revision)) return "formHistory";
    const entry = await pendingEvent(conn, row).catch(() => undefined);
    if (entry?.event.kind !== "submission") return "formUpdate";
    const { submission: s } = entry.event;
    const { routed_calendar: route, booking_id: booking } = entry.object;
    if (s.deleted || s.prospectId !== b.prospect?.id || s.form?.id !== b.form?.id) return "formContact";
    if (route != null && (!isRecord(route) || route.id !== b.calendar?.id || s.routedCalendar?.id !== b.calendar?.id))
      return "formRoute";
    if (i === rows.length - 1) {
      if (row.type !== "submission.booked" || s.status !== "booked" || booking !== b.id || s.bookingId !== b.id)
        return "formStatus";
      if (abandonedAt !== undefined && abandonedAt >= entry.event.timestamp) return "formOrder";
      return { resumed: abandonedAt !== undefined };
    }
    // Calvana can mark an idle form abandoned once, then book that same
    // submission. Receipt arrival times do not order these two subjects.
    if (row.type === "submission.abandoned") {
      if (booking !== null || s.status !== "partial") return "formStatus";
      if (route === undefined) return "formRoute";
      if (abandonedAt !== undefined || b.bookedAt === undefined || entry.event.timestamp >= b.bookedAt)
        return "formOrder";
      abandonedAt = entry.event.timestamp;
      continue;
    }
    if (booking != null || (row.type !== "submission.created" && row.type !== "submission.completed") ||
        (s.status !== "partial" && s.status !== "completed")) return "formStatus";
  }
  return "formHistory";
}

// This checks the original contacts and references only. Changes in host,
// video, attendance and portal link visibility do not rewrite the original.
async function originalContact(
  ctx: QueryCtx, conn: Connection, read: Read, row: Receipt, object: Projection, form: Projection, prospect: Projection | null,
): Promise<Detail | { contact: Record<string, unknown>; phone: string; resumed: boolean }> {
  const { tenantId } = conn;
  if (object.applied >= 0 || object.baselineAt !== undefined || object.meetingId || row.meetingId ||
      object.subjectId !== row.subjectId || form.meetingId ||
      [object, form, prospect].some(o => o && (o.workspaceId !== conn.workspaceId || o.deleted || o.spam ||
        o.contactReviewReceiptId)) || (prospect && prospect.observed !== prospect.applied)) return "projection";
  if (row.fromLog === undefined || row.waitingFor || row.importReview || row.reviewedBy) return "creation";
  const history = await read.rows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", q => q.eq("tenantId", tenantId)
      .eq("subjectId", row.subjectId)), 8);
  if (read.state.capped || history[0]?._id !== row._id || history.at(-1)?.revision !== object.observed)
    return "bookingHistory";
  const creation = await retainedCreation(conn, row);
  if (!creation || creation.occurredAt !== row.occurredAt) return "creation";
  const b = creation.booking;
  if (!b.prospect?.phone || !b.calendar || !b.form || b.submissionId !== form.subjectId ||
      b.bookedAt !== row.occurredAt || b.bookedAt < conn.connectedAt || b.status !== "scheduled" ||
      !b.startAt || !b.endAt || b.endAt <= b.startAt ||
      (prospect && prospect.subjectId !== b.prospect.id) ||
      (object.prospectId && object.prospectId !== b.prospect.id)) return "creation";
  const [tenant] = await read.documents([tenantId], id => ctx.db.get("tenants", id));
  if (!tenant || !await issuedWhileSelected(ctx, tenant, "calvana", b.bookedAt)) return "selection";
  const contact: unknown = JSON.parse(creation.raw).data.object.prospect;
  const phone = normalizePhone(b.prospect.phone);
  if (!isRecord(contact) || !phone) return "creation";
  for (let i = 1; i < history.length; i++) {
    const update = history[i];
    if (update.revision === history[i - 1].revision || update.state !== "pending" ||
        ["booking.created", "booking.rescheduled", "booking.brought_forward", "booking.cancelled", "booking.restored"]
          .includes(update.type)) return "bookingUpdate";
    const entry = await pendingEvent(conn, update).catch(() => undefined);
    if (entry?.event.kind !== "booking") return "bookingUpdate";
    const next = entry.event.booking;
    const person = entry.object.prospect;
    if (next.status !== b.status || next.bookedAt !== b.bookedAt || next.startAt !== b.startAt ||
        next.endAt !== b.endAt || next.submissionId !== b.submissionId || next.form?.id !== b.form.id ||
        next.calendar?.id !== b.calendar.id) return "slotChange";
    if (!isRecord(person) ||
        ["id", "first_name", "last_name", "email", "phone"].some(key => person[key] !== contact[key]))
      return "contactChange";
  }
  if ((await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId", q =>
      q.eq("tenantId", tenantId).eq("calvanaBookingId", b.id)), 1)).length ||
      (await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaSubmissionId", q =>
        q.eq("tenantId", tenantId).eq("calvanaSubmissionId", form.subjectId)), 1)).length) return "linked";
  const trail = await waitingForm(ctx, conn, read, form, b);
  if (typeof trail === "string") return trail;
  return { contact, phone, resumed: trail.resumed };
}

// Choose the call before inspecting body retention. A missing webhook must
// never make one of two possible calls look like the only candidate.
async function earlierCall(
  ctx: QueryCtx, read: Read, conn: Connection, people: People, phone: string,
  links: (Projection | null)[],
) {
  const { tenantId } = conn;
  const [match] = people.matches;
  if (people.partial || people.matches.length !== 1 || match.via?.length !== 1 || match.via[0] !== "Phone") return;
  const [hit] = await read.rows(ctx.db.query("leadIdentifiers").withIndex("by_tenantId_and_type_and_value", q =>
    q.eq("tenantId", tenantId).eq("type", "phone").eq("value", phone)), 1);
  if (!hit || links.some(o => o?.leadId && o.leadId !== hit.leadId)) return;
  const [person] = await read.documents([hit.leadId], id => ctx.db.get("leads", id));
  if (!person || person.tenantId !== tenantId || person.status === "merged" || person.mergedIntoLeadId) return;
  const deals = await read.rows(ctx.db.query("opportunities").withIndex("by_tenantId_and_leadId", q =>
    q.eq("tenantId", tenantId).eq("leadId", person._id)), 5);
  let remaining = 8;
  let prior;
  for (const deal of deals) {
    const calls = await read.rows(ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt", q =>
      q.eq("opportunityId", deal._id)), remaining);
    remaining -= calls.length;
    for (const call of calls) {
      if (call.tenantId !== tenantId) return;
      if (call.bookingProvider === "calvana") continue;
      if (prior || call.calvanaBookingId || !match.calls.some(c => c.id === call._id && c.provider === "calendly")) return;
      prior = { person, deal, call };
    }
  }
  if (!read.state.capped) return prior;
}

async function compareEarlier(
  ctx: QueryCtx, read: Read, prior: NonNullable<Awaited<ReturnType<typeof earlierCall>>>,
  bookedAt: number, contact: Record<string, unknown>,
): Promise<ReturnType<typeof compareFields> | Detail> {
  const { person, deal, call } = prior;
  const { tenantId, calendlyEventUri: event, calendlyInviteeUri: invitee } = call;
  if (!event || !invitee || call.status === "canceled" || call.canceledAt !== undefined ||
      call.rescheduledFromMeetingId || (await read.rows(ctx.db.query("meetings")
        .withIndex("by_rescheduledFromMeetingId", q => q.eq("rescheduledFromMeetingId", call._id)), 1)).length) return "record";
  const [byEvent] = await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_calendlyEventUri", q =>
    q.eq("tenantId", tenantId).eq("calendlyEventUri", event)), 1);
  const [byInvitee] = await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_calendlyInviteeUri", q =>
    q.eq("tenantId", tenantId).eq("calendlyInviteeUri", invitee)), 1);
  const [fact] = await read.rows(ctx.db.query("calendlyBookingFacts")
    .withIndex("by_tenantId_and_eventUri_and_inviteeUri", q => q.eq("tenantId", tenantId).eq("eventUri", event)), 1);
  if (byEvent?._id !== call._id || byInvitee?._id !== call._id ||
      (fact && (fact.inviteeUri !== invitee || fact.canceledAt !== undefined || fact.rescheduled))) return "record";

  // A later merge or repoint can rewrite a delivery's lead and deal.
  const history = await read.rows(ctx.db.query("domainEvents")
    .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", q =>
      q.eq("tenantId", tenantId).eq("entityType", "meeting").eq("entityId", call._id)), 32);
  const creations = history.filter(e => e.eventType === "meeting.created");
  const [created] = creations;
  if (creations.length !== 1 || created.leadId !== person._id || created.source !== "pipeline" ||
      !created.metadata) return "event";
  try {
    if (JSON.parse(created.metadata)?.opportunityId !== deal._id) return "event";
  } catch {
    return "event";
  }
  const retained = await retainedInvitation(ctx, read, call, deal, bookedAt, "history");
  if (!retained) return "delivery";
  const { original, raw } = retained;
  const slot = original.scheduled_event;
  if (!isRecord(slot) || typeof slot.start_time !== "string" || typeof slot.end_time !== "string" ||
      original.status !== "active" || slot.status !== "active" || original.rescheduled !== false || original.cancellation != null ||
      slot.cancellation != null) return "slot";
  const start = Date.parse(slot.start_time);
  const end = Date.parse(slot.end_time);
  if (start !== call.scheduledAt || !(end > start) ||
      Math.max(1, Math.round((end - start) / 60_000)) !== call.durationMinutes) return "slot";
  const saved = await read.rows(ctx.db.query("meetingFormResponses")
    .withIndex("by_meetingId", q => q.eq("meetingId", call._id)), 50);
  if (read.state.capped || saved.some(s => s.tenantId !== tenantId || s.opportunityId !== deal._id ||
      s.leadId !== person._id || s.capturedAt !== raw.receivedAt)) return "answers";
  return compareFields(contact, original, person.fullName, saved);
}

export async function originalInvitations(
  ctx: QueryCtx, conn: Connection, row: Receipt, people: People, object: Projection | null,
  form: Projection | null, prospect: Projection | null,
): Promise<Comparison> {
  const read = invitationReads();
  let reason: Unavailable["reason"] = "calvana";
  const unavailable = (detail: Detail): Unavailable => ({
    status: "unavailable", reason, detail: read.state.capped ? "limit" : detail,
  });
  try {
    // Reserve room for the fixed 2 MiB read budget, one final document and
    // the rest of the review. Reading evidence must not break the dialog.
    const room = await ctx.meta.getTransactionMetrics();
    if (!object || !form) return unavailable("projection");
    if (room.bytesRead.remaining < 5 * 1024 * 1024 ||
        room.documentsRead.remaining < 300 || room.databaseQueries.remaining < 100)
      return unavailable("limit");
    const current = await originalContact(ctx, conn, read, row, object, form, prospect);
    if (typeof current === "string") return unavailable(current);
    reason = "candidate";
    const prior = await earlierCall(ctx, read, conn, people, current.phone, [object, form, prospect]);
    if (!prior) return unavailable("candidate");
    reason = "calendly";
    const result = await compareEarlier(ctx, read, prior, row.occurredAt, current.contact);
    if (typeof result === "string") return unavailable(result);
    return current.resumed ? { ...result, resumed: true } : result;
  } catch {
    // Unreadable original evidence leaves the existing review available.
    return unavailable(reason === "calvana" ? "creation" : reason === "candidate" ? "candidate" : "delivery");
  }
}
