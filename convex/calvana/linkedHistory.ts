import { ConvexError, v, type Infer } from "convex/values";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { open, request } from "./api";
import {
  attendanceIssue, bookingFieldIssue, canceled, checkedChange, difference, fingerprint, historyIssue, retention,
  validCursor, type EventCheck,
} from "./bookingHistory";
import { bookingFields, canonical, deliveryDigest } from "./cancellation";
import { CalvanaError, CalvanaResponseTooLarge } from "./client";
import { parseCalvanaBooking, parseCalvanaEvent, repeatedContactEmail, type CalvanaBooking, type CalvanaEvent } from "./events";
import { objectState } from "./inbox";
import { contactFormDigest, contactFormIssue } from "./linkedContact";
import { page, snapshotHash } from "./sync";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type BookingEvent = Extract<CalvanaEvent, { kind: "booking" }>;
type Fields = Record<string, unknown>;
const limit = 12;
const maxBytes = 2 * 1024 * 1024;
const bytes = (value: string) => new TextEncoder().encode(value).length;
const digest = (value: unknown) => sha256Hex(canonical(value));

// Scope is checked before both reads. Keep these extra receipts out of the
// ordinary comparison, which also controls what unlinked calls can import.
export async function linkedState(ctx: QueryCtx, conn: Connection, id: string) {
  const { tenantId, workspaceId } = conn;
  const obj = await objectState(ctx, tenantId, id);
  if (!obj?.meetingId || obj.workspaceId !== workspaceId || obj.baselineAt === undefined) return;
  const held = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", id).eq("state", "held").gte("revision", 0)).first();
  if (!held || held.workspaceId !== workspaceId) return;
  const meeting = await ctx.db.get("meetings", obj.meetingId);
  if (!meeting || meeting.tenantId !== tenantId || meeting.bookingProvider !== "calvana" ||
      meeting.calvanaBookingId !== id) return;
  const deal = await ctx.db.get("opportunities", meeting.opportunityId);
  if (deal?.tenantId !== tenantId || (obj.leadId && obj.leadId !== deal.leadId)) return;
  const lead = await ctx.db.get("leads", deal.leadId);
  if (lead?.tenantId !== tenantId) return;
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", id)), 50, undefined, 4 * 1024 * 1024);
  if (rows.some((r) => r.workspaceId !== workspaceId)) throw new ConvexError("Check the Calvana workspace again.");
  const applied = rows.filter((r) => r.baseline && r.state === "applied");
  if (!applied.length && !capped) return;
  const firstId = applied.find((r) => !r.proposal?.fromId)?.meetingId;
  const original = firstId && firstId !== meeting._id ? await ctx.db.get("meetings", firstId) : meeting;
  const validOriginal = original?.tenantId === tenantId && original.calvanaBookingId === id &&
    original.opportunityId === deal._id && original.bookingProvider === "calvana" ? original : null;
  // Receipt state can change while both cursor revisions stay the same.
  const receipts = await Promise.all(rows.map(async ({ body, ...r }) => [r, body && await sha256Hex(body)]));
  // A refresh can change the membership used to identify an event actor
  // without invalidating the approved host mappings.
  const stamp = await digest([conn._id, conn.generation, conn.approvedAt,
    ...(conn.rosterAt === undefined ? [] : [conn.rosterAt]), conn.mappings, conn.catalog.members, obj, receipts,
    capped, meeting, validOriginal, deal, lead._id]);
  return { rows, obj, meeting, original: validOriginal, stamp, capped, baselineAt: obj.baselineAt, lead, deal };
}
export type LinkedState = NonNullable<Awaited<ReturnType<typeof linkedState>>>;

// Compare the stored slot separately from the copy projection. Neither
// includes all the event fields, and a join can leave both unchanged.
export function bookingSlot(b: CalvanaBooking) {
  return digest([b.startAt, b.endAt, b.host?.id, b.calendar?.id, b.prospect?.id, b.form?.id, b.submissionId ?? null]);
}
export function savedSlot(m: Doc<"meetings">) {
  return digest([m.scheduledAt, m.scheduledAt + m.durationMinutes * 60_000, m.calvanaHostId,
    m.calvanaCalendarId, m.calvanaProspectId, m.calvanaFormId, m.calvanaSubmissionId ?? null]);
}

const fact = v.object({
  id: v.string(), type: v.string(), revision: v.number(), at: v.number(), occurredAt: v.number(),
  hash: v.string(), snapshot: v.string(), slot: v.string(), description: v.string(),
  review: v.optional(v.object({ delivery: v.string(), issue: v.optional(v.string()) })),
});
type Fact = Infer<typeof fact>;
export const linkedLog = v.object({
  stamp: v.string(), events: v.optional(v.array(fact)), endpoint: v.string(), terminal: v.optional(v.string()),
  contactForm: v.optional(v.string()), elapsedTransfer: v.optional(v.string()),
  inspection: v.optional(v.union(v.literal("joinedMove"), v.literal("blockedMove"), v.literal("taggedCancellation"))),
});
export type LinkedLog = Infer<typeof linkedLog>;

const fieldGroups: [string, string[]][] = [
  ["time", ["start_at", "end_at"]], ["host", ["host"]], ["move count", ["reschedule_count"]],
  ["confirmation", ["confirmation"]], ["video", ["conferencing"]], ["availability", ["free"]],
  ["status", ["status"]], ["attendance", ["attendance"]], ["outcome", ["outcome"]],
  ["contact", ["prospect"]], ["guests", ["guest_emails"]], ["form answers", ["answers"]],
  ["route", ["calendar", "form", "submission_id"]], ["source", ["setter", "booked_by", "channel", "url_params"]],
  ["time zone", ["timezone"]], ["update time", ["updated_at"]],
];

function groups(keys: string[]) {
  const remaining = new Set(keys);
  const labels: string[] = [];
  for (const [label, fields] of fieldGroups) {
    if (fields.some((field) => remaining.has(field))) labels.push(label);
    for (const field of fields) remaining.delete(field);
  }
  if (remaining.size) labels.push("other fields");
  return labels.join(", ");
}

const eventNames: Record<BookingEvent["type"], string> = {
  "booking.created": "Booked", "booking.updated": "Updated", "booking.rescheduled": "Rescheduled",
  "booking.brought_forward": "Brought forward", "booking.confirmed": "Confirmed",
  "booking.unconfirmed": "Confirmation removed", "booking.cancelled": "Canceled",
  "booking.host_changed": "Host changed", "booking.restored": "Restored",
  "booking.host_joined": "Host joined", "booking.prospect_joined": "Prospect joined",
  "booking.outcome_recorded": "Provider outcome recorded",
};

function previousFields(type: BookingEvent["type"], keys: string[], previous: unknown) {
  // A move can leave the host and confirmation untouched. Check any
  // supplied old values, but require only those that actually changed.
  const changedOrSupplied = (k: string) => keys.includes(k) || (isRecord(previous) && Object.hasOwn(previous, k));
  switch (type) {
    case "booking.created": case "booking.host_joined": case "booking.prospect_joined": return [];
    case "booking.updated": return keys.filter((k) => ["free", "guest_emails", "conferencing"].includes(k));
    case "booking.confirmed": case "booking.unconfirmed": return ["confirmation"];
    case "booking.host_changed": return ["host"];
    case "booking.outcome_recorded": return keys.filter((k) => ["attendance", "outcome"].includes(k));
    case "booking.cancelled": return keys.filter((k) => ["status", "attendance", "outcome"].includes(k));
    case "booking.restored": return ["status", "attendance", "outcome", "start_at", "end_at", "host", "confirmation"]
      .filter(changedOrSupplied);
    case "booking.rescheduled": case "booking.brought_forward":
      return ["start_at", "end_at", "host", "confirmation"].filter(changedOrSupplied);
  }
}

function actorName(actor: unknown, b: CalvanaBooking) {
  const exact = (type: string, reason: string | null, member: string | null = null) =>
    canonical(actor) === canonical({ type, reason, member_id: member, api_key_id: null, app: null });
  if (exact("system", "conferencing")) return "video service";
  if (exact("system", "attendance")) return "attendance service";
  if (exact("prospect", null)) return "prospect";
  if (b.host && exact("member", null, b.host.id)) return "booked host";
  if (isRecord(actor) && typeof actor.member_id === "string" && exact("member", null, actor.member_id)) return "other member";
  return "other or unverified actor";
}

type Entry = { event: BookingEvent; fields: Fields; complete: boolean };
export type HistoryEntry = Entry & { actor: unknown; previous: unknown };

// The prior slot can itself be a replacement. An event's recording time
// and the booking's update time can differ. Neither is the delivery time.
function moveTimingIssue(prior: BookingEvent, move: BookingEvent) {
  const { startAt: start, endAt: end } = prior.booking;
  const { startAt: next, endAt: nextEnd, updatedAt: updated } = move.booking;
  const message = "Calvana did not verify the move before both scheduled start times.";
  if (!start || !end || !next || !nextEnd || !updated) return message;
  const relative = (at: number) => {
    const oldSlot = at < start ? "before the prior slot started" : at === start ? "at the prior start" :
      at < end ? "during the prior slot" : at === end ? "at the prior end" : "after the prior slot ended";
    const newSlot = at < next ? "before the new start" : at === next ? "at the new start" :
      at < nextEnd ? "during the new slot" : at === nextEnd ? "at the new end" : "after the new slot ended";
    return oldSlot + ", " + newSlot;
  };
  const joined = prior.type === "booking.host_joined";
  const order = updated < prior.timestamp ? "before" : updated === prior.timestamp ? "at the same time as" : "after";
  return message + " Move recorded " + relative(move.timestamp) + ". Booking updated " + relative(updated) +
    (joined ? ", " + order + " the host join. Host join recorded " + relative(prior.timestamp) : "") + ".";
}

// Approval depends on the actual envelope, never the diagnostic text. The
// first receipt has usually lost its body. Check its transition to the first
// retained event here, while the complete provider creation is available.
export function transitionIssue(
  event: BookingEvent, actor: unknown, fields: Fields, previous: unknown, prior?: Entry,
) {
  return validateTransition(event, actor, fields, previous, prior, false);
}

function validateTransition(
  event: BookingEvent, actor: unknown, fields: Fields, previous: unknown, prior: Entry | undefined, afterJoin: boolean,
) {
  const { booking: b, type, timestamp } = event;
  const before = prior?.fields;
  const who = actorName(actor, b);
  const member = (who === "other member" || who === "booked host") && !!event.actor?.memberId;
  if (timestamp > Date.now() || timestamp < Date.now() - retention ||
      !b.bookedAt || !b.updatedAt || !b.startAt || b.bookedAt >= b.startAt ||
      b.updatedAt < b.bookedAt || b.updatedAt > timestamp ||
      (prior && (timestamp < prior.event.timestamp || b.updatedAt < prior.event.booking.updatedAt! ||
        event.revision !== prior.event.revision + 1)))
    return type === "booking.rescheduled" && b.updatedAt && b.updatedAt > timestamp
      ? "The booking update is dated after Calvana recorded the move."
      : "Check event order, update times and the 30-day history.";
  if (type === "booking.cancelled") {
    const result = canceled.safeParse(fields.outcome).data;
    if (!before || !member || !result || result.recorded_by !== "host" ||
        fields.status !== "cancelled" || fields.attendance !== "cancelled" ||
        fields.free !== true || fields.conferencing !== null)
      return "Verify who canceled the call, its availability and the canceled invitation.";
    if (timestamp >= b.startAt || Date.parse(result.recorded_at) < prior!.event.booking.updatedAt! ||
        Date.parse(result.recorded_at) > b.updatedAt)
      return "Calvana did not verify this cancellation before the scheduled start.";
    if (canonical(previous) !== canonical({ status: "scheduled", attendance: "upcoming", outcome: null }) ||
        difference(before, fields).some((k) =>
          !["updated_at", "attendance", "status", "outcome", "free", "conferencing"].includes(k)))
      return "The cancellation differs from the preceding invitation.";
    return;
  }
  if (fields.status !== "scheduled" || fields.free !== false ||
      (type !== "booking.outcome_recorded" && (fields.attendance !== "upcoming" || fields.outcome !== null)))
    return "Check the status and attendance before this change.";
  if (type === "booking.created") {
    if (prior || previous !== null || fields.reschedule_count !== 0 ||
        !(who === "prospect" && fields.booked_by === null || member && event.actor?.memberId === b.bookedById))
      return "Check who booked the original invitation and its starting state.";
    return;
  }
  if (!before) return "The first booking event is missing.";
  if (type === "booking.updated" && who === "video service")
    return checkedChange(event, before, fields, previous);
  if (type === "booking.confirmed" && who === "prospect") {
    const at = b.confirmation?.confirmedAt;
    if (!at || at < prior!.event.booking.updatedAt! || at > b.updatedAt)
      return "Check the invitation confirmation time.";
    return checkedChange(event, before, fields, previous);
  }
  if (type === "booking.outcome_recorded" && who === "attendance service" &&
      fields.attendance === "no_show_prospect") {
    // The provider must positively report the absence. A missing join
    // or a clock transition on its own cannot establish a no-show.
    if (prior?.event.type !== "booking.host_joined" || !b.outcome?.recordedAt ||
        prior.event.timestamp > b.outcome.recordedAt) return "Check the host’s join before the attendance report.";
    return attendanceIssue(event, fields, previous, before, "no_show_prospect");
  }
  if ((type === "booking.host_joined" && who === "booked host") ||
      (type === "booking.prospect_joined" && who === "prospect") ||
      (type === "booking.outcome_recorded" && who === "attendance service"))
    return attendanceIssue(event, fields, previous, before);
  if (type === "booking.rescheduled") {
    const old = prior!.event.booking;
    const keys = difference(before, fields);
    const expected = previousFields(type, keys, previous);
    if (!old.startAt || !old.endAt || !b.endAt || old.startAt === b.startAt ||
        old.endAt - old.startAt !== b.endAt - b.startAt || old.status !== "scheduled" ||
        old.attendance !== "upcoming" || old.free !== false || before.outcome !== null ||
        b.updatedAt <= old.updatedAt! ||
        keys.some((k) => !["start_at", "end_at", "updated_at", "host", "confirmation", "reschedule_count"].includes(k)) ||
        canonical(previous) !== canonical(Object.fromEntries(expected.map((k) => [k, before[k]]))))
      return "The move does not match the preceding time, host and invitation.";
    if (afterJoin) {
      const join = prior!.event;
      if (join.type !== "booking.host_joined" || join.timestamp < old.startAt || b.updatedAt <= join.timestamp)
        return "The host must join during the middle slot before the booking update.";
      if (timestamp >= b.startAt) return "Calvana recorded the move at or after the new slot started.";
      if (timestamp >= old.endAt) return "Calvana recorded the move at or after the end of the middle slot.";
    } else if (timestamp >= Math.min(old.startAt, b.startAt)) {
      return moveTimingIssue(prior!.event, event);
    }
    const prospect = who === "prospect";
    if ((!prospect && !member) || fields.reschedule_count !== Number(before.reschedule_count) + (prospect ? 1 : 0) ||
        (keys.includes("host") && (!prospect || !old.host || !b.host || old.host.id === b.host.id)) ||
        (keys.includes("confirmation") && (!old.confirmation?.confirmed || b.confirmation?.confirmed !== false)))
      return "Check who moved the invitation, the prior confirmation and the move count.";
    return;
  }
  if (type === "booking.brought_forward" || type === "booking.host_changed")
    return "Review the move and host history before changing the CRM slot.";
  return "Check the event type and who made this change in Calvana.";
}

export const contactHistory = [
  "booking.created", "booking.updated", "booking.rescheduled", "booking.confirmed", "booking.cancelled",
];

// Apply the ordinary transition checks as well. These restrictions only
// narrow the single pre-import move and subsequent cancellation.
export function contactTransitionIssue(
  conn: Connection, index: number, event: BookingEvent, actor: unknown, fields: Fields, prior?: Entry,
) {
  const issue = contactFormIssue(conn, fields, event.booking);
  if (issue) return issue;
  const who = actorName(actor, event.booking);
  if (event.type !== contactHistory[index] ||
      who !== ["prospect", "video service", "prospect", "prospect", "other member"][index])
    return "Check who booked, moved, confirmed and canceled this invitation.";
  if (event.type === "booking.rescheduled" && (!prior ||
      canonical(prior.fields.host) !== canonical(fields.host) ||
      canonical(prior.fields.confirmation) !== canonical(fields.confirmation)))
    return "The original move must keep the same host and confirmation.";
  if (event.type === "booking.cancelled" &&
      !conn.catalog.members.some((m) => m.id === event.actor?.memberId && m.active))
    return "Verify the member who canceled this call in the connected workspace.";
}

// These checks explain two histories outside the ordinary approval rules.
// They never replace an ordinary event issue or supply an approval key.
const joinedHistory = [
  "booking.created", "booking.updated", "booking.rescheduled", "booking.host_joined",
  "booking.rescheduled", "booking.host_joined", "booking.prospect_joined", "booking.outcome_recorded",
];
type Inspection = "joinedMove" | "taggedCancellation";

function taggedContact(fields: Fields, question?: string) {
  if (!question || !Array.isArray(fields.answers) || !isRecord(fields.prospect) ||
      !isRecord(fields.url_params) || fields.setter !== null || fields.booked_by !== null || fields.channel !== null)
    return false;
  const params = fields.url_params;
  const email = fields.prospect.email;
  const normalized = typeof email === "string" && normalizeEmail(email);
  const answers = fields.answers.filter(a => isRecord(a) && a.question_id === question);
  const [answer] = answers;
  // Classify a mismatch for display only. No normalized value is used to
  // match a person, validate the configured handle or waive campaign checks.
  return typeof email === "string" && !!normalized && !isPlaceholderEmail(normalized) &&
    email === email.trim() && !normalizeInstagramHandle(email) &&
    answers.length === 1 && answer.type === "text" && answer.truncated === false &&
    typeof answer.value === "string" && answer.value === answer.text && answer.value !== email &&
    answer.value.toLowerCase() === email.toLowerCase() && !normalizeInstagramHandle(answer.value) &&
    Object.keys(params).length === 3 && ["utm_source", "utm_medium", "utm_campaign"].every(k =>
      typeof params[k] === "string" && params[k].trim().length > 0);
}

export function inspectedStep(
  conn: Connection, kind: Inspection, i: number, event: BookingEvent, actor: unknown, fields: Fields,
  previous: unknown, prior?: Entry, previousAt = prior?.event.timestamp,
): { issue?: string } | undefined {
  const b = event.booking;
  const who = actorName(actor, b);
  const routes = conn.mappings?.forms.filter(f => f.formId === b.form?.id);
  const question = routes?.length === 1 ? routes[0].handleQuestion : undefined;
  const joined = kind === "joinedMove";
  const types = joined ? joinedHistory : contactHistory;
  const actors = joined
    ? ["prospect", "video service", "booked host", "booked host", "booked host",
      "booked host", "prospect", "attendance service"]
    : ["prospect", "video service", "prospect", "prospect", "other member"];
  if (event.type !== types[i] || who !== actors[i] ||
      (event.actor?.memberId && !conn.catalog.members.some(m => m.id === event.actor?.memberId)) ||
      bookingFieldIssue(fields, b, joined ? question : undefined)) return;
  // The transaction starts at the retained video. Only the action
  // can compare it with the full, metadata-only creation.
  const issue = i === 1 && !prior ? undefined :
    validateTransition(event, actor, fields, previous, prior, joined && i === 4);
  if (!joined) {
    if (issue || !taggedContact(fields, question)) return;
    if (i === 2 && (!prior || canonical(prior.fields.host) !== canonical(fields.host) ||
        canonical(prior.fields.confirmation) !== canonical(fields.confirmation))) return;
    if (i === 4 && !conn.catalog.members.some(m => m.id === event.actor?.memberId && m.active)) return;
    return {};
  }
  if (!b.startAt || !b.endAt || b.confirmation?.confirmed !== false ||
      (prior && prior.event.booking.host?.id !== b.host?.id)) return;
  if ((i < 2 && issue) || (previousAt !== undefined && event.timestamp < previousAt)) return;
  // A recognizable sequence can still fail a clock or field check. The
  // action records only that distinction. Replay the sealed events to
  // derive the explanation and withhold it if a later receipt disagrees.
  if (event.timestamp === previousAt)
    return { issue: "Calvana recorded this event at the same time as the previous one." };
  if (i < 2) return {};
  if (!prior) return;
  if (i === 2 || i === 4) {
    if (!b.updatedAt || b.updatedAt <= prior.event.timestamp)
      return { issue: "The booking update time for this move must follow the preceding event." };
    if (difference(prior.fields, fields).some(k => !["start_at", "end_at", "updated_at"].includes(k)))
      return { issue: "The move changed more than the scheduled time." };
  } else if (i === 3 || i === 5 || i === 6) {
    const join = i === 6 ? "the prospect joining" : "the host joining";
    const slot = i === 3 ? "middle" : "new";
    if (event.timestamp < b.startAt)
      return { issue: `Calvana recorded ${join} before the ${slot} slot started.` };
    if (event.timestamp >= b.endAt)
      return { issue: `Calvana recorded ${join} at or after the end of the ${slot} slot.` };
    // A join can advance updated_at. validateTransition checks that clock
    // and the join's previous values against the actual event above.
    if (difference(prior.fields, fields).some(key => key !== "updated_at"))
      return { issue: "The invitation changed when someone joined the call." };
  } else {
    const recorded = b.outcome?.recordedAt;
    if (b.attendance !== "conducted" || !recorded) return;
    if (recorded < b.endAt)
      return { issue: "Calvana recorded attendance before the new slot ended." };
    if (recorded <= prior.event.timestamp)
      return { issue: "The attendance report must follow the prospect’s join." };
  }
  return { issue };
}

function describeChange({ event, fields, complete }: Entry, actor: unknown, previous: unknown, prior?: Entry) {
  const who = actorName(actor, event.booking);
  const labels = [eventNames[event.type], who];
  if (!complete) labels.push("incomplete booking fields or answers");
  if (!prior || event.type === "booking.created") {
    if (prior || event.type !== "booking.created" || previous !== null) labels.push("check the start of the history");
    return labels.join(" · ");
  }
  const before = prior.fields;
  const keys = difference(before, fields).filter((k) => k !== "updated_at");
  const expected = previousFields(event.type, keys, previous);
  const values = expected.length ? Object.fromEntries(expected.map((k) => [k, before[k]])) : null;
  const clock = event.type === "booking.outcome_recorded" && before.attendance === "upcoming" &&
    before.outcome === null && prior.event.booking.endAt && event.timestamp >= prior.event.booking.endAt &&
    canonical(previous) === canonical({ attendance: "unknown", outcome: null });
  if (clock) labels.push("attendance changed with the clock");
  else if (canonical(previous) !== canonical(values) || expected.some((k) => !(k in before)))
    labels.push("previous values differ");
  if (complete && prior.complete && event.type === "booking.updated" && who === "video service" &&
      fields.status === "scheduled" && fields.attendance === "upcoming" && fields.outcome === null && fields.free === false &&
      !checkedChange(event, before, fields, previous)) labels[0] = "Video became ready";
  else if (keys.length) labels.push("changed " + groups(keys));
  else labels.push("no booking field changed");
  if (event.revision <= prior.event.revision || event.timestamp < prior.event.timestamp) labels.push("check event order");
  else if (event.revision > prior.event.revision + 1) labels.push("revision numbers skip");
  return labels.join(" · ");
}

export async function linkedPage(ctx: ActionCtx, conn: Connection, id: string, cursor?: string) {
  return page.parse(await request(ctx, conn, "/events", {
    history: true, maxResponseBytes: maxBytes, query: { object_id: id, limit: limit + 1, cursor },
  }));
}

export function linkedReadIssue(error: unknown) {
  if (error instanceof ConvexError) throw error;
  if (error instanceof CalvanaResponseTooLarge) return historyIssue("large");
  if (error instanceof CalvanaError && error.status === 429) return historyIssue("busy");
  if (error instanceof CalvanaError && [401, 403].includes(error.status)) return historyIssue("denied");
  return historyIssue("unavailable");
}

// Keep raw log events inside the action. Only bounded fingerprints and
// allowlisted descriptions travel back to the authorized comparison query.
export async function readLinkedHistory(
  ctx: ActionCtx, conn: Connection, id: string, stamp: string, currentBooking: () => Promise<unknown>,
  review = false, deadline?: number, reviewContactAnswers = false,
  inspect?: (entry: HistoryEntry) => void,
): Promise<{ log: LinkedLog; raw?: string; cursor?: string }> {
  const events: Fact[] = [];
  const contact: { issue?: string; description: string }[] = [];
  let joined = review;
  let blockedMove = false;
  let tagged = review && reviewContactAnswers;
  const fail = (message: string) => ({ log: { stamp, endpoint: message } });
  const large = () => fail(historyIssue("large"));
  const incomplete = () => fail(historyIssue("unavailable"));
  // Paired invitations share a deadline from the first read. A single
  // booking only uses it once the creation shows the repeated email.
  const expired = () => deadline !== undefined && (!reviewContactAnswers || contact.length > 0) &&
    Date.now() >= deadline;
  let cursor: string | undefined;
  const seen = new Set<string>();
  let prior: Entry | undefined;
  let total = 0;
  try {
    for (let i = 0; i < 3; i++) {
      if (expired()) return incomplete();
      const response = await linkedPage(ctx, conn, id, cursor);
      if (events.length + response.data.length > limit) return large();
      for (const item of response.data) {
        total += bytes(JSON.stringify(item));
        if (total > maxBytes) return large();
        const event = parseCalvanaEvent(item);
        if (!isRecord(item) || event.kind !== "booking" || event.test || event.workspaceId !== conn.workspaceId ||
            event.subjectId !== id) return incomplete();
        const { fields, hash, previous } = await fingerprint(item);
        const b = event.booking;
        const question = conn.mappings?.forms.find((f) => f.formId === b.form?.id)?.handleQuestion;
        const issue = bookingFieldIssue(fields, b, question);
        const memberId = event.actor?.memberId;
        const missingMember = memberId && !conn.catalog.members.some((m) => m.id === memberId);
        const entry = { event, fields, complete: !issue };
        inspect?.({ ...entry, actor: item.actor, previous });
        const description = describeChange(entry, item.actor, previous, prior);
        if (joined) {
          const step = inspectedStep(conn, "joinedMove", events.length, event, item.actor, fields, previous, prior);
          joined = !!step;
          if (step?.issue) blockedMove = true;
        }
        tagged &&= !!inspectedStep(conn, "taggedCancellation", events.length, event, item.actor, fields, previous, prior);
        // Keep the ordinary diagnosis until the entire event sequence is
        // known. No other history gets the contact-answer interpretation.
        if (review && reviewContactAnswers && events.length < contactHistory.length &&
            event.type === contactHistory[events.length] && contact.length === events.length &&
            (contact.length || repeatedContactEmail(fields, question))) {
          const problem = contactTransitionIssue(conn, events.length, event, item.actor, fields, prior) ??
            transitionIssue(event, item.actor, fields, previous, prior);
          contact.push({ issue: problem, description: describeChange({ ...entry, complete: !problem },
            item.actor, previous, prior && { ...prior, complete: !contact.at(-1)?.issue }) });
        }
        events.push({
          id: event.id, type: event.type, revision: event.revision, hash, at: event.timestamp,
          occurredAt: event.type === "booking.created" ? b.bookedAt ?? event.timestamp : event.timestamp,
          snapshot: await snapshotHash(b), slot: await bookingSlot(b),
          description: review && issue?.answer ? description + " · " + issue.message : description,
          ...(review ? { review: {
            delivery: await deliveryDigest(item),
            issue: issue?.message ?? (missingMember ? "Verify this member in the connected workspace." :
              transitionIssue(event, item.actor, fields, previous, prior)),
          } } : {}),
        });
        prior = entry;
      }
      cursor = response.next_cursor ?? undefined;
      if (!validCursor(cursor) || seen.has(cursor)) return incomplete();
      seen.add(cursor);
      if (response.has_more) continue;
      if (expired()) return incomplete();
      const latest = await currentBooking();
      const b = parseCalvanaBooking(latest);
      if (!isRecord(latest) || b.id !== id || (latest.workspace_id !== undefined && latest.workspace_id !== conn.workspaceId))
        return incomplete();
      const raw = JSON.stringify(latest);
      if (bytes(raw) > 768 * 1024) return large();
      if (expired()) return incomplete();
      const tail = await linkedPage(ctx, conn, id, cursor);
      if (!validCursor(tail.next_cursor)) return incomplete();
      if (tail.has_more || tail.data.length) return fail(historyIssue("changed"));
      const delta = prior && difference(prior.fields, bookingFields(latest));
      const endpoint = !delta ? "Calvana returned no events for this booking." : delta.length
        ? "The current invitation differs from the last event in " + groups(delta) + "."
        : "The current invitation matches the last event.";
      const checkContact = contact.length === contactHistory.length && contact.length === events.length &&
        delta?.length === 0;
      if (checkContact) {
        for (const [index, event] of events.entries()) {
          const { issue, description } = contact[index];
          event.review!.issue = issue;
          event.description = issue ? description + " · " + issue : description;
        }
      }
      // Diagnostics may explain an imported transfer after the attendance
      // clock advances. Only an exact match can supply a review terminal.
      const elapsedTransfer = review && prior?.event.type === "booking.host_changed" &&
        delta?.length === 1 && delta[0] === "attendance" && prior.fields.attendance === "upcoming" &&
        b.attendance === "unknown" && b.endAt !== undefined && b.endAt <= Date.now();
      const inspection: LinkedLog["inspection"] = delta?.length !== 0 ? undefined :
        joined && events.length === joinedHistory.length ? (blockedMove ? "blockedMove" : "joinedMove") :
        tagged && events.length === contactHistory.length ? "taggedCancellation" : undefined;
      const log = { stamp, events, endpoint,
        ...(inspection ? { inspection } : {}),
        ...(elapsedTransfer ? { elapsedTransfer: await digest(bookingFields(latest)) } : {}),
        ...(checkContact ? { contactForm: await contactFormDigest(conn, b) } : {}),
        ...(review && delta?.length === 0 ? { terminal: await digest(prior!.fields) } : {}) };
      if (bytes(JSON.stringify(log)) > 64 * 1024) return large();
      // Only the action needs the cursor to recheck overlapping reads.
      // It can rotate between requests and is never part of consent.
      return { log, raw, cursor };
    }
  } catch (error) {
    return fail(linkedReadIssue(error));
  }
  return incomplete();
}

async function matchReceipt(conn: Connection, row: Receipt, fact: Fact) {
  if (row.eventId !== fact.id || row.revision !== fact.revision || row.type !== fact.type ||
      row.occurredAt !== fact.occurredAt) return "receipt details differ";
  if (!row.body) return "metadata only, saved body unavailable";
  try {
    const raw = JSON.parse(await open(conn, "event:" + row.eventId, row.body));
    return (await fingerprint(raw)).hash === fact.hash ? "saved event matches" : "saved event differs";
  } catch {
    return "saved event unreadable";
  }
}

function placement(row: Receipt, fact: Fact, baselineAt: number) {
  if (fact.at > baselineAt) return "recorded after import";
  const when = fact.at === baselineAt ? "recorded at import" : "recorded before import";
  return row.receivedAt > baselineAt ? when + ", received later" : when;
}

export async function compareLinkedHistory(
  conn: Connection, b: CalvanaBooking, log: LinkedLog, state: LinkedState | undefined,
): Promise<EventCheck> {
  const changes: string[] = [];
  const result = (message: string) => ({ verified: false, changes, message });
  if (!state || state.stamp !== log.stamp)
    return result("The saved booking history changed during this check. Check the booking again.");
  if (state.capped) return result(historyIssue("large"));
  const events = log.events;
  if (!events) return result(log.endpoint);
  const { rows, obj, meeting, original, baselineAt } = state;
  const real = rows.filter((r) => !r.baseline);
  const copies = rows.filter((r) => r.baseline);
  const currentSlot = await savedSlot(meeting);
  const originalSlot = original && await savedSlot(original);
  const latest = await snapshotHash(b);
  if (!original || !copies.some((r) => r.state === "applied" && r.meetingId === original._id))
    changes.push("Check the link to the original imported meeting.");
  if (obj.observed !== events.at(-1)?.revision) changes.push("The latest saved revision differs from the event log.");
  for (const copy of copies) {
    if (copy.state === "ignored") continue;
    const label = copy.state === "applied" ? "Applied copy" :
      copy.proposal?.requiresOwner ? "Owner review copy" : "Unapplied copy";
    const matches = events.filter((e) => e.snapshot === copy.snapshotHash).map((e) => e.revision);
    changes.push(label + (matches.length === 1 ? " · saved fields match revision " + matches[0]
      : matches.length ? " · ambiguous match at revisions " + matches.join(", ")
      : " · no matching revision") + (copy._id === obj.driftReceiptId ? " · current change proposal" : "") +
      (copy.snapshotHash === latest ? " · matches today’s saved fields" : " · differs from today’s invitation"));
  }
  for (const e of events) {
    const labels = ["Revision " + e.revision, e.description];
    if (e.at < Date.now() - retention) labels.push("outside the 30-day history");
    if (e.at > Date.now()) labels.push("future timestamp");
    if (events.some((other) => other !== e && (other.id === e.id || other.revision === e.revision)))
      labels.push("duplicate log entry");
    const local = real.filter((r) => !r.protectedDelivery && (r.eventId === e.id || r.revision === e.revision));
    if (!local.length) labels.push("missing in Magnus");
    if (local.length > 1) labels.push("multiple saved events");
    for (const row of local) {
      labels.push(await matchReceipt(conn, row, e), placement(row, e, baselineAt), row.state);
      if (row.state === "held" && row.reason === "Processing failed. Check the connection and retry.")
        labels.push("processing failed");
    }
    labels.push(e.slot === originalSlot ? "original CRM slot and host" :
      e.slot === currentSlot ? "current CRM slot and host" : "different slot, host or booking identity");
    changes.push(labels.join(" · "));
  }
  for (const row of real) {
    if (row.protectedDelivery) {
      changes.push("Revision " + row.protectedDelivery.revision + " · " +
        (row.protectedDelivery.kind === "alias" ? "equivalent delivery" : "separate protected delivery"));
    } else if (!events.some((e) => e.id === row.eventId || e.revision === row.revision)) {
      changes.push("Revision " + row.revision + " · " + row.state + " · " +
        (row.occurredAt < Date.now() - retention ? "outside the 30-day history" : "missing from Calvana’s log"));
    }
  }
  return result(log.endpoint + " Calvana can omit events. Copies save selected fields only. This check leaves the changes on hold.");
}
