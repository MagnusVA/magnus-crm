import { ConvexError, v, type Infer } from "convex/values";
import { z } from "zod";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { isInternalUtm } from "../lib/attribution/resolveAttribution";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { open, request } from "./api";
import { bookingFields, canonical, deliveryDigest, terminalDigests } from "./cancellation";
import { safeTags } from "./bookings";
import { CalvanaError } from "./client";
import { answerTypes, maxAnswerLabelLength, parseCalvanaEvent, type CalvanaEvent } from "./events";
import { optionalImport } from "./inboxQueue";
import { page, snapshotHash } from "./sync";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type BookingEvent = Extract<CalvanaEvent, { kind: "booking" }>;
type Fields = Record<string, unknown>;
export type EventCheck = { verified: boolean; message: string; changes: string[] };
// Only the read model goes to the browser. Reconstruct this proof from local
// receipts inside the transaction, never from an approval or a client payload.
export type OriginalProof = {
  tracking: Doc<"calvanaObjects">;
  rows: Receipt[];
  events: { row: Receipt; event: BookingEvent }[];
  elapsed?: true;
  hasTracking: boolean;
  campaign?: { bookingId: string; prospectId: string; tags: NonNullable<ReturnType<typeof safeTags>> };
  digest: string;
};
export type CancellationProof = {
  tracking: Doc<"calvanaObjects">;
  copy: Receipt;
  events: { row: Receipt; digest: string }[];
  terminal: Awaited<ReturnType<typeof terminalDigests>>;
  canceledAt: number;
  digest: string;
};

const limit = 5;
export const retention = 30 * 86_400_000;
export const historyLog = v.union(
  v.array(v.string()), v.literal("busy"), v.literal("denied"), v.literal("unavailable"), v.literal("large"), v.literal("changed"),
);
type Log = Infer<typeof historyLog>;

export async function fingerprint(raw: unknown) {
  if (!isRecord(raw) || !isRecord(raw.data)) throw new Error("Invalid event history");
  const fields = bookingFields(raw.data.object);
  const hash = await sha256Hex(canonical({ ...raw, data: { ...raw.data, object: fields } }));
  return { fields, hash, previous: raw.data.previous };
}

export function validCursor(cursor: string | null | undefined): cursor is string {
  // Calvana's EventList always provides a continuation, even on the last
  // page. Without it we can't check for activity during the invitation read.
  return !!cursor?.trim() && cursor.length <= 20_000;
}

// Unlike predecessor recovery, a comparison never ingests a delivery. Only
// fingerprints of the returned events cross the boundary to the query.
export async function readHistory(ctx: ActionCtx, conn: Connection, id: string, currentBooking: (log: string[]) => Promise<unknown>)
  : Promise<{ log: Log; raw?: string }> {
  const hashes: string[] = [];
  const seen = new Set<string>();
  const read = async (cursor?: string) => page.parse(await request(ctx, conn, "/events", {
    history: true,
    query: { object_id: id, limit: limit + 1, cursor },
  }));
  let cursor: string | undefined;
  let bytes = 0;
  let raw: string | undefined;
  try {
    for (let i = 0; i < 3; i++) {
      const response = await read(cursor);
      if (hashes.length + response.data.length > limit) return { log: "large" };
      for (const event of response.data) {
        bytes += new TextEncoder().encode(JSON.stringify(event)).length;
        if (bytes > 2 * 1024 * 1024) return { log: "large" };
        hashes.push((await fingerprint(event)).hash);
      }
      cursor = response.next_cursor ?? undefined;
      if (!validCursor(cursor) || seen.has(cursor)) return { log: "unavailable" };
      if (!response.has_more) {
        // Contact details can change without a revision. Conversely a join can
        // advance the revision while leaving the invitation unchanged.
        raw = JSON.stringify(await currentBooking(hashes));
        const tail = await read(cursor);
        if (!validCursor(tail.next_cursor)) return { log: "unavailable", raw };
        return { log: tail.has_more || tail.data.length ? "changed" : hashes, raw };
      }
      seen.add(cursor);
    }
    return { log: "unavailable" };
  } catch (error) {
    if (error instanceof ConvexError) throw error;
    if (error instanceof CalvanaError) {
      if (error.status === 429) return { log: "busy", raw };
      if (error.status === 401 || error.status === 403) return { log: "denied", raw };
    }
    return { log: "unavailable", raw };
  }
}

const confirmation = z.discriminatedUnion("confirmed", [
  z.strictObject({ confirmed: z.literal(false), confirmed_at: z.null(), source: z.null() }),
  z.strictObject({ confirmed: z.literal(true), confirmed_at: z.iso.datetime({ offset: true }), source: z.string().min(1) }),
]);
const meeting = z.strictObject({ provider: z.enum(["zoom", "google_meet"]), status: z.enum(["pending", "ready"]) });
const member = z.object({
  id: z.string().regex(/^mem_[A-Za-z0-9_-]{1,128}$/), name: z.string(), email: z.email({ pattern: z.regexes.html5Email }),
});
// The normal worker can use partial summaries. A history match requires the
// actual fields, even when every copy would otherwise omit the same value.
const metadata = z.object({
  confirmation,
  conferencing: meeting.nullable(),
  guest_emails: z.array(z.string()),
  host: member,
  calendar: z.object({ name: z.string(), duration_minutes: z.int().positive() }),
  prospect: z.object({ first_name: z.string(), last_name: z.string(), email: z.string(), phone: z.string() }),
  form: z.object({ id: z.string().regex(/^frm_[A-Za-z0-9_-]{1,128}$/), name: z.string() }).nullable(),
  submission_id: z.string().regex(/^sub_[A-Za-z0-9_-]{1,128}$/).nullable(),
  reschedule_count: z.int().nonnegative(),
  timezone: z.string().trim().min(1),
  created_at: z.iso.datetime({ offset: true }),
}).refine((b) => (b.form === null) === (b.submission_id === null));
const source = z.object({
  setter: member.nullable(),
  booked_by: member.nullable(),
  channel: z.string().trim().min(1).nullable(),
  // Check every raw entry, including keys a record parser would discard.
  url_params: z.custom((value) => isRecord(value) && Object.entries(value).every(([key, item]) =>
    !!key.trim() && typeof item === "string" && !!item.trim())),
});
const answers = z.array(z.object({
  question_id: z.string().regex(/^qst_[A-Za-z0-9_-]{1,128}$/),
  question_text: z.string().max(maxAnswerLabelLength).trim().min(1),
  type: z.enum(answerTypes),
  value: z.union([z.string(), z.array(z.string()), z.boolean(), z.null()]),
  text: z.string(),
  truncated: z.literal(false),
}));

// The display parser prefers text. Never let a different display answer
// conceal the submitted identity when checking this or a competing booking.
export function sameHandle(value: unknown, text: unknown) {
  return typeof value === "string" && typeof text === "string" &&
    normalizeInstagramHandle(value) === normalizeInstagramHandle(text);
}

// Only fixed descriptions may leave the comparison. In particular, never
// include a parser error, question label, submitted value or handle.
export function answerIssue(raw: unknown, booking: BookingEvent["booking"], handleQuestion?: string) {
  const parsed = answers.safeParse(raw);
  if (!parsed.success) {
    const [index, field] = parsed.error.issues[0]?.path ?? [];
    switch (field) {
      case "question_id": return "A form question has a missing or invalid identifier.";
      case "question_text": return "A form question has a missing, blank or oversized label.";
      case "type": return "A form answer has an unsupported question type.";
      case "truncated":
        return Array.isArray(raw) && typeof index === "number" && raw[index]?.truncated === true
          ? "Calvana shortened a form answer in this event."
          : "A form answer is missing a valid truncation flag.";
      case "value": return "A form answer has a missing or unsupported value.";
      case "text": return "A form answer is missing its display text.";
      default: return "The form answers are missing or malformed.";
    }
  }
  const fields = parsed.data;
  if (booking.truncated) return "The answer list exceeds the booking review limit.";
  if (new Set(fields.map((a) => a.question_id)).size !== fields.length)
    return "The same question appears more than once in the form answers.";
  // The display parser intentionally skips unanswered questions. Their exact
  // JSON is still checked against every event and the live invitation.
  const displayed = new Set(booking.answers?.map((a) => a.id));
  for (const a of fields) {
    if (a.value === null) {
      if (a.text !== "") return "An unanswered question has display text.";
      continue;
    }
    const handle = a.question_id === handleQuestion;
    if (!displayed.has(a.question_id)) {
      if (typeof a.value === "string" && !a.value.trim() && !a.text.trim())
        return handle ? "The Instagram answer contains only blank text." : "A blank text answer was skipped.";
      if (Array.isArray(a.value) && !a.value.length && !a.text.trim()) return "An empty selection was skipped.";
      return "Magnus could not display an answer in full.";
    }
    if (!handle) continue;
    if (a.type !== "text" || typeof a.value !== "string") return "The Instagram answer is not a text response.";
    if (!normalizeInstagramHandle(a.text)) return "The displayed Instagram answer is not a valid handle.";
    if (!normalizeInstagramHandle(a.value)) return "The submitted Instagram answer is not a valid handle.";
    if (!sameHandle(a.value, a.text)) return "The submitted and displayed Instagram handles do not match.";
  }
}

function bookingDetailsIssue(fields: Fields, b: BookingEvent["booking"]) {
  if (!b.bookedAt || !b.startAt || !b.endAt || !b.updatedAt || b.endAt <= b.startAt)
    return "Check the booking, update and appointment times.";
  if (!b.calendar || !b.host || !b.prospect) return "Check the calendar, host and prospect identifiers.";
  const parsed = metadata.safeParse(fields);
  if (!parsed.success) {
    switch (parsed.error.issues[0]?.path[0]) {
      case "prospect": return "The prospect contact fields are incomplete.";
      case "host": case "calendar": return "Check the host and calendar details.";
      case "confirmation": case "conferencing": return "Check the confirmation and video meeting details.";
      case "timezone": case "created_at": return "Check the time zone and invitation creation time.";
      case "guest_emails": return "Check the booking’s guest list.";
      case "reschedule_count": return "Check the number of previous moves.";
      default: return "Check the original form and its submission reference.";
    }
  }
  if (!source.safeParse(fields).success) return "Check the booking source, creator and campaign details.";
}

export function bookingFieldIssue(fields: Fields, b: BookingEvent["booking"], handleQuestion?: string) {
  const details = bookingDetailsIssue(fields, b);
  if (details) return { message: details, answer: false };
  const answer = answerIssue(fields.answers, b, handleQuestion);
  if (answer) return { message: answer, answer: true };
}

export function completeBookingFields(fields: Fields, b: BookingEvent["booking"], handleQuestion?: string) {
  return !bookingFieldIssue(fields, b, handleQuestion);
}

export function difference(a: Fields, b: Fields) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => canonical(a[k]) !== canonical(b[k]));
}

export function sameInvitation(a: unknown, b: unknown) {
  return difference(bookingFields(a), bookingFields(b)).length === 0;
}

function describe(keys: string[]) {
  if (keys.some((key) => ["prospect", "answers", "guest_emails", "submission_id"].includes(key)))
    return "The contact, guests or form answers differ. Compare the original submission with the invitation.";
  if (keys.some((key) => ["host", "calendar", "form", "start_at", "end_at", "free"].includes(key)))
    return "The host, route, time or availability changed. Review the booking in Calvana.";
  if (keys.some((key) => ["setter", "booked_by", "channel", "url_params"].includes(key)))
    return "The booking source or credit details differ. Check the original booking.";
  return "The booking differs from its recorded changes. Check the latest invitation and event history.";
}

export function checkedChange(event: BookingEvent, before: Fields, after: Fields, previous: unknown) {
  const key = event.type === "booking.updated" ? "conferencing" :
    event.type === "booking.confirmed" || event.type === "booking.unconfirmed" ? "confirmation" : undefined;
  const changed = difference(before, after).filter((k) => k !== "updated_at");
  if (!key || changed.length !== 1 || changed[0] !== key) return describe(changed);
  if (!isRecord(previous) || canonical(previous) !== canonical({ [key]: before[key] }))
    return "Calvana’s previous values do not match the preceding event. Review the missing change.";
  if (key === "conferencing") {
    const from = meeting.safeParse(before.conferencing).data;
    const to = meeting.safeParse(after.conferencing).data;
    if (from?.status !== "pending" || to?.status !== "ready" || from.provider !== to.provider)
      return "Check the video meeting change in Calvana.";
  } else {
    const from = confirmation.safeParse(before.confirmation).data;
    const to = confirmation.safeParse(after.confirmation).data;
    if (!from || !to || from.confirmed === to.confirmed || to.confirmed !== (event.type === "booking.confirmed"))
      return "Check the change to the invitation’s confirmation in Calvana.";
  }
}

const elapsedSequence = [
  "booking.created", "booking.updated", "booking.host_joined", "booking.prospect_joined", "booking.outcome_recorded",
] as const;
const canceledSequence = ["booking.created", "booking.updated", "booking.cancelled"];
export const canceled = z.strictObject({
  status: z.literal("cancelled"), recorded_by: z.enum(["prospect", "host"]),
  recorded_at: z.iso.datetime({ offset: true }), cancel_reasons: z.array(z.string()),
});

function cancellationIssue(event: BookingEvent, actor: unknown, fields: Fields, previous: unknown, before?: Fields) {
  const b = event.booking;
  const final = event.type === "booking.cancelled";
  const video = event.type === "booking.updated";
  const outcome = final && canceled.safeParse(fields.outcome).data;
  const host = outcome && outcome.recorded_by === "host";
  if (canonical(actor) !== canonical({
    type: video ? "system" : host ? "member" : "prospect", reason: video ? "conferencing" : null,
    member_id: host ? b.host!.id : null, api_key_id: null, app: null,
  })) return "Check who made the booking and who canceled it in Calvana.";
  if (fields.booked_by !== null || !b.form || !b.submissionId || b.updatedAt! < b.bookedAt! ||
      b.updatedAt! > event.timestamp || event.timestamp >= b.startAt!)
    return "Check the original form and timing of the cancellation in Calvana.";
  if (!final) {
    if (b.status !== "scheduled" || fields.attendance !== "upcoming" || fields.outcome !== null || fields.free !== false)
      return "The call was already changed before the cancellation.";
    return before ? checkedChange(event, before, fields, previous) : undefined;
  }
  if (!before || !outcome || b.status !== "cancelled" || fields.attendance !== "cancelled" ||
      fields.free !== true || fields.conferencing !== null || Date.parse(outcome.recorded_at) > b.updatedAt! ||
      Date.parse(outcome.recorded_at) < Date.parse(String(before.updated_at)))
    return "Check the canceled status, video meeting, availability and cancellation time in Calvana.";
  if (canonical(previous) !== canonical({ status: "scheduled", attendance: "upcoming", outcome: null }))
    return "The cancellation doesn’t confirm the previous booking status and attendance.";
  const changed = difference(before, fields)
    .filter((key) => !["updated_at", "attendance", "status", "outcome", "free", "conferencing"].includes(key));
  if (changed.length) return describe(changed);
}
const conducted = z.strictObject({
  status: z.literal("conducted"), recorded_by: z.literal("system"),
  recorded_at: z.iso.datetime({ offset: true }), cancel_reasons: z.tuple([]),
});

const prospectAbsent = conducted.extend({ status: z.literal("no_show_prospect") });
const bothAbsent = conducted.extend({ status: z.literal("no_show_both") });

// Only this complete history can establish attendance for a past invitation.
// The generic event parser intentionally omits some actor and outcome fields.
function elapsedIssue(
  event: BookingEvent, actor: unknown, fields: Fields, previous: unknown, before: Fields | undefined,
) {
  const b = event.booking;
  const host = event.type === "booking.host_joined";
  const result = event.type === "booking.outcome_recorded";
  const reason = result ? "attendance" : event.type === "booking.updated" ? "conferencing" : null;
  const expected = {
    type: reason ? "system" : host ? "member" : "prospect", reason,
    member_id: host ? b.host!.id : null, api_key_id: null, app: null,
  };
  if (canonical(actor) !== canonical(expected))
    return "Calvana’s event history doesn’t confirm who booked, joined or recorded this call.";
  if (fields.status !== "scheduled" || fields.free !== false || fields.booked_by !== null ||
      fields.reschedule_count !== 0 || b.bookedAt! >= b.startAt! || event.timestamp < b.bookedAt! ||
      b.updatedAt! < b.bookedAt! || b.updatedAt! > Date.now())
    return "Check the original booking, timing and availability for this past call.";
  if (!result && (fields.attendance !== "upcoming" || fields.outcome !== null))
    return "Attendance changed before the final result. Compare the full history in Calvana.";
  if (!before) return;
  if (event.type === "booking.updated") return checkedChange(event, before, fields, previous);
  return attendanceIssue(event, fields, previous, before);
}

// Called after checking the actor, event order and invitation identity.
export function attendanceIssue(
  event: BookingEvent, fields: Fields, previous: unknown, before: Fields,
  expected: "conducted" | "no_show_prospect" | "no_show_both" = "conducted",
) {
  const b = event.booking;
  const result = event.type === "booking.outcome_recorded";
  const changed = difference(before, fields).filter((k) => k !== "updated_at");
  if (!result) {
    if (previous !== null) return "The join event includes an unexpected booking change.";
    return changed.length ? describe(changed) : undefined;
  }
  const schema = expected === "conducted" ? conducted : expected === "no_show_both" ? bothAbsent : prospectAbsent;
  const outcome = schema.safeParse(fields.outcome).data;
  if (!outcome || fields.attendance !== expected || Date.parse(outcome.recorded_at) < b.endAt! ||
      Date.parse(outcome.recorded_at) > b.updatedAt! || b.updatedAt! > event.timestamp)
    return expected === "conducted" ? "Calvana didn’t confirm a completed call through its automatic attendance check." :
      "Calvana didn’t verify a prospect no-show through its automatic attendance check.";
  // The clock alone can change upcoming to unknown after the scheduled
  // end, without an event or an updated_at change (Calvana webhooks).
  if (!["upcoming", "unknown"].some((attendance) => canonical(previous) === canonical({ attendance, outcome: null })))
    return "Calvana’s previous attendance or outcome doesn’t match this call.";
  if (changed.some((key) => key !== "attendance" && key !== "outcome")) return describe(changed);
}

export function historyIssue(failure: Exclude<Log, string[]>) {
  switch (failure) {
    case "changed": return "Another event arrived during this check. Check the booking again.";
    case "busy": return "Calvana is busy. Check the booking again in a few minutes.";
    case "denied": return "Calvana denied access to booking history. Check the Calvana connection in Booking.";
    case "unavailable": return "Calvana’s event history is unavailable. Check the booking again.";
    case "large": return "This history is too large to verify here. Review the changes in Calvana.";
  }
}

// Describe only fields on the verified invitation. Neither parameter names
// nor their values are safe to echo. Normalization here is for display only.
function recordedSource(fields: Fields, booking: BookingEvent["booking"]) {
  const labels: string[] = [];
  if (fields.setter !== null) labels.push("a setter");
  if (fields.booked_by !== null) labels.push("a staff booker");
  if (fields.channel !== null) labels.push("a channel");

  const keys = isRecord(fields.url_params) ? Object.keys(fields.url_params) : [];
  const normalized = keys.map((key) => key.trim().toLowerCase());
  const tags = safeTags(booking);
  for (const name of ["utm_source", "utm_medium"] as const) {
    const count = normalized.filter((key) => key === name).length;
    if (!count) continue;
    const status = !tags?.[name] ? "filtered out" : count > 1 ? "some filtered out" : "passes Magnus filters";
    labels.push((name === "utm_source" ? "UTM source" : "UTM medium") + " (" + status + ")");
  }
  if (isInternalUtm(tags)) labels.push("a Magnus internal source marker");
  if (normalized.includes("utm_campaign")) labels.push("UTM campaign");
  if (normalized.includes("utm_content")) labels.push("UTM content");
  if (normalized.includes("utm_term")) labels.push("UTM term");
  if (normalized.some((key) => key.startsWith("utm_") && !/^utm_(source|medium|campaign|content|term)$/.test(key)))
    labels.push("other UTM parameters");
  if (keys.includes("visitor_id")) labels.push("a visitor ID parameter");
  const click = ["gclid", "fbclid", "msclkid", "ttclid"];
  if (keys.some((key) => click.includes(key))) labels.push("an ad click ID parameter");
  if (keys.some((key, i) => !normalized[i].startsWith("utm_") && key !== "visitor_id" && !click.includes(key)))
    labels.push("other URL parameters");

  if (!labels.length) return "";
  const list = labels.length > 1 ? labels.slice(0, -1).join(", ") + " and " + labels.at(-1) : labels[0];
  return " Calvana recorded " + list + " on this invitation." +
    (keys.length ? " Calvana can carry URL parameters over from an earlier booking." : "") +
    " These fields alone don’t establish team credit.";
}

export async function compareHistory(
  conn: Connection, rawBooking: unknown, rows: Receipt[], tracking: Doc<"calvanaObjects"> | null,
  log: Log,
): Promise<{ check: EventCheck; proof?: OriginalProof; cancellation?: CancellationProof }> {
  const changes: string[] = [];
  const hold = (message: string) => ({ check: { verified: false, message, changes } });
  const incomplete = "Magnus can’t verify the waiting events. Check the original booking and sync history.";
  const aliases = rows.filter((r) => r.protectedDelivery?.kind === "alias");
  const real = rows.filter((r) => !r.baseline && r.protectedDelivery?.kind !== "alias");
  const copies = rows.filter((r) => r.baseline);
  if (!Array.isArray(log)) return hold(historyIssue(log));
  if (real.length > limit || copies.length > 16) return hold(historyIssue("large"));
  if (!real.length || log.length !== real.length) return hold("Calvana and Magnus returned different event lists. Check the sync before deciding.");
  if (!tracking || tracking.workspaceId !== conn.workspaceId || tracking.tenantId !== conn.tenantId ||
      tracking.applied !== -1 || tracking.meetingId || tracking.leadId || tracking.deleted || tracking.lastType ||
      tracking.baselineAt !== undefined || tracking.reviewedThrough !== undefined || tracking.driftReceiptId ||
      tracking.reviewedSourceDigest !== undefined || tracking.campaignReview !== undefined ||
      tracking.cancellationReviewId || tracking.canceledBeforeImport ||
      tracking.observed !== real.at(-1)?.revision) return hold(incomplete);
  const snapshots = new Set<string>();
  const events: OriginalProof["events"] = [];
  const elapsed = real.length === elapsedSequence.length && real.every((r, i) => r.type === elapsedSequence[i]);
  const cancellation = real.length === canceledSequence.length && real.every((r, i) => r.type === canceledSequence[i]);
  const reviewed: CancellationProof["events"] = [];
  if (cancellation && copies.length !== 1) return hold("Verify the single schedule copy from before this cancellation.");
  let last: { fields: Fields; event: BookingEvent } | undefined;
  try {
    for (const [i, row] of real.entries()) {
      if (row.tenantId !== conn.tenantId || row.workspaceId !== conn.workspaceId || row.subjectId !== tracking.subjectId ||
          !row.body || row.protectedDelivery || row.fromLog === undefined || row.meetingId || row.coveredBy || row.waitingFor ||
          row.proposal?.requiresOwner || row.proposal?.fromId || row.state !== (i === 0 ? "held" : "pending"))
        return hold(incomplete);
      const raw = JSON.parse(await open(conn, "event:" + row.eventId, row.body));
      const event = parseCalvanaEvent(raw);
      if (event.kind !== "booking" || event.test || event.subjectId !== row.subjectId || event.workspaceId !== row.workspaceId ||
          event.id !== row.eventId || event.type !== row.type || event.revision !== row.revision ||
          row.occurredAt !== (i === 0 ? event.booking.bookedAt : event.timestamp)) return hold(incomplete);
      const { fields, hash, previous } = await fingerprint(raw);
      if (hash !== log[i]) return hold("A saved event differs from Calvana’s log. Check the original delivery and any edits to form questions.");
      if (event.timestamp > Date.now()) return hold("The delivery time is in the future. Check the booking again shortly.");
      if (event.timestamp < Date.now() - retention)
        return hold("The delivery is outside Calvana’s 30-day event history.");
      const b = event.booking;
      if (!source.safeParse(fields).success)
        return hold("Magnus couldn’t verify the booking source or credit details. Check the original booking.");
      const handleQuestion = conn.mappings?.forms.find((f) => f.formId === b.form?.id)?.handleQuestion;
      if (answerIssue(fields.answers, b, handleQuestion))
        return hold("Magnus couldn’t read every original form answer. Compare the submission in Calvana.");
      if (!b.bookedAt || !b.startAt || !b.endAt || !b.updatedAt || b.endAt <= b.startAt ||
          !b.calendar || !b.host || !b.prospect || !metadata.safeParse(fields).success) return hold(incomplete);
      if (!last) {
        if (event.type !== "booking.created" || previous !== null) return hold(incomplete);
      } else {
        if (event.revision <= last.event.revision || event.timestamp < last.event.timestamp ||
            b.updatedAt < last.event.booking.updatedAt!) return hold(incomplete);
        if (!cancellation && event.type === "booking.cancelled")
          return hold("Calvana recorded a cancellation. Check the current invitation before taking any action.");
      }
      if (cancellation) {
        if (last && event.revision !== last.event.revision + 1)
          return hold("A revision is missing from the history of this cancellation.");
        const issue = cancellationIssue(event, raw.actor, fields, previous, last?.fields);
        if (issue) return hold(issue);
        if (i) changes.push(i === 1 ? "Video meeting ready" : "Canceled before the call started");
      } else if (elapsed) {
        if (b.endAt > Date.now()) return hold("This call hasn’t ended yet. Check it again after its scheduled end.");
        if (last && event.revision !== last.event.revision + 1)
          return hold("A revision is missing from the history of this past call.");
        const issue = elapsedIssue(event, raw.actor, fields, previous, last?.fields);
        if (issue) return hold(issue);
        if (i) changes.push(["Video meeting ready", "Host joined", "Prospect joined", "Calvana recorded the call as conducted"][i - 1]);
      } else if (last) {
        if (event.type === "booking.host_joined" || event.type === "booking.prospect_joined" || event.type === "booking.outcome_recorded")
          return hold("Calvana reported attendance or a result. Verify the call before recording any outcome in Magnus.");
        const issue = checkedChange(event, last.fields, fields, previous);
        if (issue) return hold(issue);
        changes.push(event.type === "booking.updated" ? "Video meeting ready" :
          event.type === "booking.confirmed" ? "Invitation confirmed" : "Confirmation withdrawn");
      }
      if (!cancellation && !elapsed && (b.status !== "scheduled" || b.attendance !== "upcoming" || fields.outcome !== null || b.free !== false))
        return hold("Check the booking status, attendance and availability in Calvana.");
      if (cancellation || aliases.length) reviewed.push({ row, digest: await deliveryDigest(raw) });
      if (copies.length && ((!elapsed && !cancellation) || i < 2)) snapshots.add(await snapshotHash(b));
      events.push({ row, event });
      last = { fields, event };
    }
    if (!last) return hold(incomplete);
    const changed = difference(last.fields, bookingFields(rawBooking));
    if (changed.length) return hold(describe(changed));
    const start = last.event.booking.startAt;
    if (!start || (!elapsed && !cancellation && start <= Date.now())) return hold("The scheduled time has passed. Check attendance in Calvana.");
    if (copies.some((r) => r.tenantId !== conn.tenantId || r.workspaceId !== conn.workspaceId ||
        r.subjectId !== tracking.subjectId || !optionalImport(r, Infinity) || !snapshots.has(r.snapshotHash!) ||
        (elapsed && (r.receivedAt < last!.event.booking.bookedAt! || r.receivedAt >= start)) ||
        r.proposal?.after !== start))
      return hold("A schedule copy differs from the recorded events. Check the earlier time and host.");
    if (aliases.some((r) => r.tenantId !== conn.tenantId || r.workspaceId !== conn.workspaceId ||
        r.subjectId !== tracking.subjectId || r.state !== "ignored" || r.body || r.meetingId || r.waitingFor ||
        !reviewed.some(({ row, digest }) => row._id === r.coveredBy && row.revision === r.revision &&
          digest === r.protectedDelivery?.digest))) return hold(incomplete);
    const digest = await sha256Hex(canonical([tracking, rows.map((r) => ({ ...r, body: undefined })), log]));
    if (cancellation) {
      const canceledAt = last.event.booking.outcome?.recordedAt;
      const [copy] = copies;
      if (!canceledAt || copy.receivedAt < last.event.booking.bookedAt! || copy.receivedAt > canceledAt ||
          copy.proposal?.before !== undefined || copy.protectedDelivery) return hold(incomplete);
      return {
        check: { verified: true, changes, message: "The original booking, schedule copy and cancellation agree with Calvana." },
        cancellation: { tracking, copy, events: reviewed, canceledAt, digest, terminal: await terminalDigests(last.fields) },
      };
    }
    // Source fields are identical across the saved creation, every allowed
    // update and the live invitation. The display parser drops some URL keys.
    const { setter, booked_by, channel, url_params } = last.fields;
    const hasTracking = setter !== null || booked_by !== null || channel !== null ||
      !isRecord(url_params) || Object.keys(url_params).length > 0;
    const creation = events[0].event;
    const tags = creation.exactCampaign && creation.actor?.type === "prospect" &&
      setter !== null && channel !== null && booked_by === null ? safeTags(creation.booking) : undefined;
    const campaign = tags?.utm_source && tags.utm_medium && tags.utm_campaign && !isInternalUtm(tags)
      ? { bookingId: creation.subjectId, prospectId: creation.booking.prospect!.id, tags } : undefined;
    return {
      check: {
        verified: true, changes,
        message: "The saved events match Calvana’s event log and the current invitation." +
          recordedSource(last.fields, last.event.booking),
      },
      proof: { tracking, rows, events, hasTracking, campaign, digest, ...(elapsed ? { elapsed: true as const } : {}) },
    };
  } catch {
    return hold(incomplete);
  }
}
