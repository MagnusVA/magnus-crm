import { z } from "zod";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";

const bookingEventTypes = [
  "booking.created",
  "booking.rescheduled",
  "booking.brought_forward",
  "booking.cancelled",
  "booking.restored",
  "booking.host_changed",
  "booking.confirmed",
  "booking.unconfirmed",
  "booking.updated",
  "booking.prospect_joined",
  "booking.host_joined",
  "booking.outcome_recorded",
] as const;

const submissionEventTypes = [
  "submission.created",
  "submission.disqualified",
  "submission.abandoned",
  "submission.blocked",
  "submission.completed",
  "submission.booked",
  "submission.deleted",
] as const;

const prospectEventTypes = ["prospect.created", "prospect.updated"] as const;
const noteEventTypes = ["note.created", "note.updated", "note.deleted"] as const;

export const CALVANA_EVENT_TYPES = [
  ...bookingEventTypes,
  ...submissionEventTypes,
  ...prospectEventTypes,
  ...noteEventTypes,
] as const;

export type CalvanaEventType = (typeof CALVANA_EVENT_TYPES)[number];

type NamedResource = { id: string; name?: string };
type Member = NamedResource & { email?: string };
type Contact = {
  id: string;
  firstName?: string;
  lastName?: string;
  name?: string;
  email?: string;
  phone?: string;
};

const urlParamKeys = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "visitor_id",
] as const;

type UrlParams = Partial<Record<(typeof urlParamKeys)[number], string>>;

type BookingAnswer = { id?: string; label: string; value: string; type: string };
type Confirmation = { confirmed: boolean; confirmedAt?: number | null; source?: string | null };
type Conferencing = { provider?: string; status?: string };
type Outcome = { status: string; recordedAt?: number; recordedBy?: string; cancelReasons?: string[] };

export type CalvanaBookingPrevious = {
  startAt?: number;
  endAt?: number;
  host?: Member;
  confirmation?: Confirmation;
  status?: string;
  attendance?: string;
  outcome?: Outcome | null;
  free?: boolean;
  conferencing?: Conferencing | null;
  guestCount?: number;
};

export type CalvanaBooking = CalvanaBookingPrevious & {
  id: string;
  calendar?: NamedResource;
  form?: NamedResource | null;
  prospect?: Contact;
  submissionId?: string | null;
  setterId?: string | null;
  bookedById?: string | null;
  channel?: string | null;
  bookedAt?: number;
  updatedAt?: number;
  timezone?: string;
  urlParams?: UrlParams;
  answers?: BookingAnswer[];
  truncated?: boolean;
  emptyForm?: true;
};

type Submission = {
  id: string;
  deleted?: true;
  status?: string;
  createdAt?: number;
  prospectId?: string;
  form?: NamedResource;
  bookingId?: string | null;
  routedCalendar?: NamedResource | null;
  qualified?: boolean | null;
  completedAt?: number | null;
  updatedAt?: number;
  urlParams?: UrlParams;
};

type Prospect = { id: string; spam?: boolean; updatedAt?: number };

type Note = {
  id: string;
  deleted?: true;
  prospectId?: string;
  authorId?: string | null;
  source?: string;
  createdAt?: number;
  updatedAt?: number;
  contentPresent?: boolean;
  contentTruncated?: boolean;
};

type Actor = { type: string; memberId?: string; apiKeyId?: string; reason?: string };

type EventEnvelope = {
  id: string;
  workspaceId: string;
  timestamp: number;
  revision: number;
  test: boolean;
  actor?: Actor;
};

export type CalvanaEvent = EventEnvelope &
  (
    | {
        kind: "booking";
        type: (typeof bookingEventTypes)[number];
        subjectId: string;
        booking: CalvanaBooking;
        // Keep this outside the booking used for stored schedule fingerprints.
        exactCampaign?: true;
        previous?: CalvanaBookingPrevious | null;
      }
    | {
        kind: "submission";
        type: (typeof submissionEventTypes)[number];
        subjectId: string;
        submission: Submission;
      }
    | { kind: "prospect"; type: (typeof prospectEventTypes)[number]; subjectId: string; prospect: Prospect }
    | { kind: "note"; type: (typeof noteEventTypes)[number]; subjectId: string; note: Note }
    | { kind: "unknown"; type: string; subjectId?: string }
  );

// Booking order uses the provider's booking time. Other receipts use the event time.
export function receiptOccurredAt(event: CalvanaEvent) {
  return event.kind === "booking" && event.type === "booking.created"
    ? event.booking.bookedAt ?? event.timestamp : event.timestamp;
}

type RecordValue = Record<string, unknown>;

const isoDatetime = z.iso.datetime({ offset: true });
const eventTypePattern = /^[a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9_-]{0,63}$/;
const tokenPattern = /^[a-z][a-z0-9_-]{0,63}$/;
const idSuffixPattern = /^[A-Za-z0-9_-]{1,128}$/;
const maxBookingAnswers = 50;
export const maxAnswerLabelLength = 256;
// The submission API returns answers up to Calvana's 3,000-character limit.
const maxAnswerLength = 3_000;
const maxAnswerCodeUnits = 2 * maxAnswerLength;
const selectionAnswerTypes = ["dropdown", "multiple_choice", "multi_select"] as const;
export const answerTypes = [
  "text",
  "long_text",
  "email",
  "phone",
  "website",
  "country",
  "checkbox",
  ...selectionAnswerTypes,
] as const;

function id(value: unknown, prefix: string): string | undefined {
  if (typeof value !== "string" || !value.startsWith(prefix)) return undefined;
  return idSuffixPattern.test(value.slice(prefix.length)) ? value : undefined;
}

function nonemptyText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || value.length > maxLength) return undefined;
  return value.trim() || undefined;
}

function token(value: unknown): string | undefined {
  return typeof value === "string" && tokenPattern.test(value) ? value : undefined;
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function withoutUndefined<T extends object>(value: T): T {
  for (const key in value) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 64 || !isoDatetime.safeParse(value).success)
    return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : undefined;
}

function contains<const T extends string>(values: readonly T[], value: string): value is T {
  return values.some((candidate) => candidate === value);
}

function resourceId(value: unknown, prefix: string): string | undefined {
  return isRecord(value) ? id(value.id, prefix) : undefined;
}

function namedResource(value: unknown, prefix: string): NamedResource | undefined {
  if (!isRecord(value)) return undefined;
  const resourceId = id(value.id, prefix);
  if (!resourceId) return undefined;
  return { id: resourceId, name: nonemptyText(value.name, 250) };
}

function member(value: unknown): Member | undefined {
  if (!isRecord(value)) return undefined;
  const resource = namedResource(value, "mem_");
  if (!resource) return undefined;
  return { ...resource, email: nonemptyText(value.email, 254)?.toLowerCase() };
}

export function contact(value: unknown): Contact | undefined {
  if (!isRecord(value)) return undefined;
  const prospectId = id(value.id, "pro_");
  if (!prospectId) return undefined;
  const firstName = nonemptyText(value.first_name, 150);
  const lastName = nonemptyText(value.last_name, 150);
  const phone = nonemptyText(value.phone, 16);
  return {
    id: prospectId,
    firstName,
    lastName,
    name: [firstName, lastName].filter(Boolean).join(" ") || undefined,
    email: nonemptyText(value.email, 254)?.toLowerCase(),
    phone: phone && /^\+[1-9]\d{1,14}$/.test(phone) ? phone : undefined,
  };
}

function parseConfirmation(value: unknown): Confirmation | undefined {
  if (!isRecord(value) || typeof value.confirmed !== "boolean") return undefined;
  return withoutUndefined({
    confirmed: value.confirmed,
    confirmedAt: value.confirmed_at === null ? null : timestamp(value.confirmed_at),
    source: value.source === null ? null : token(value.source),
  });
}

function parseConferencing(value: unknown): Conferencing | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const provider = token(value.provider);
  const status = token(value.status);
  return provider || status ? withoutUndefined({ provider, status }) : undefined;
}

function parseOutcome(value: unknown): Outcome | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const status = token(value.status);
  if (!status) return undefined;
  const cancelReasons = Array.isArray(value.cancel_reasons)
    ? value.cancel_reasons.slice(0, 10).flatMap((reason) => {
        const text = nonemptyText(reason, 500);
        return text ? [text] : [];
      })
    : undefined;
  return withoutUndefined({
    status,
    recordedAt: timestamp(value.recorded_at),
    recordedBy: token(value.recorded_by),
    cancelReasons,
  });
}

function parseUrlParams(value: unknown): UrlParams | undefined {
  if (!isRecord(value)) return undefined;
  const params: UrlParams = {};
  for (const key of urlParamKeys) {
    const text = nonemptyText(value[key], 1000);
    if (text) params[key] = text;
  }
  return params;
}

function fallbackAnswerText(value: unknown, type: (typeof answerTypes)[number]): string | undefined {
  if (type === "checkbox") return typeof value === "boolean" ? (value ? "Yes" : "No") : undefined;
  if (typeof value === "string" && type !== "multi_select") return value.trim();
  if (!contains(selectionAnswerTypes, type) || !Array.isArray(value) || value.length > maxAnswerLength)
    return undefined;

  const options: string[] = [];
  let codeUnits = 0;
  for (const option of value) {
    if (typeof option !== "string") return undefined;
    codeUnits += option.length + (options.length ? 2 : 0);
    if (codeUnits > maxAnswerCodeUnits) return undefined;
    options.push(option);
  }
  return options.join(", ").trim();
}

// Compare the provider's three unmodified strings, before the display
// parser trims text or falls back to a submitted value.
export function repeatedContactEmail(raw: unknown, question?: string) {
  if (!question || !isRecord(raw) || !isRecord(raw.prospect) || !Array.isArray(raw.answers)) return false;
  const email = raw.prospect.email;
  // A valid profile link may contain an email in its query string.
  if (typeof email !== "string" || email !== email.trim() || normalizeInstagramHandle(email)) return false;
  const normalized = normalizeEmail(email);
  const matches = raw.answers.filter((a) => isRecord(a) && a.question_id === question);
  const [a] = matches;
  return !!normalized && !isPlaceholderEmail(normalized) && matches.length === 1 &&
    a.type === "text" && a.truncated === false && a.value === email && a.text === email;
}

function parseAnswers(value: unknown): Pick<CalvanaBooking, "answers" | "truncated"> {
  if (!Array.isArray(value)) return {};
  const answers: BookingAnswer[] = [];
  let truncated = value.length > maxBookingAnswers;
  for (const answer of value.slice(0, maxBookingAnswers)) {
    if (!isRecord(answer)) continue;
    if (answer.truncated === true) {
      truncated = true;
      continue;
    }
    if (typeof answer.type !== "string" || !contains(answerTypes, answer.type)) continue;
    const label = nonemptyText(answer.question_text, maxAnswerLabelLength);
    if (!label) continue;
    const display = typeof answer.text === "string" ? answer.text.trim() : undefined;
    const text = display || fallbackAnswerText(answer.value, answer.type);
    if (!text || text.length > maxAnswerCodeUnits) continue;
    if (text.length > maxAnswerLength && [...text].length > maxAnswerLength) continue;
    answers.push({ id: id(answer.question_id, "qst_"), label, value: text, type: answer.type });
  }
  return { answers, truncated };
}

function bookingState(value: RecordValue): CalvanaBookingPrevious {
  return withoutUndefined({
    startAt: timestamp(value.start_at),
    endAt: timestamp(value.end_at),
    host: member(value.host),
    confirmation: parseConfirmation(value.confirmation),
    status: token(value.status),
    attendance: token(value.attendance),
    outcome: parseOutcome(value.outcome),
    free: boolean(value.free),
    conferencing: parseConferencing(value.conferencing),
    guestCount: Array.isArray(value.guest_emails) ? value.guest_emails.length : undefined,
  });
}

/** A booking read from the API or embedded in a signed event. */
export function parseCalvanaBooking(value: unknown): CalvanaBooking {
  if (!isRecord(value) || value.object !== "booking") throw new Error("Invalid Calvana booking");
  const bookingId = id(value.id, "bkg_");
  if (!bookingId) throw new Error("Invalid Calvana booking");
  return {
    id: bookingId,
    ...bookingState(value),
    calendar: namedResource(value.calendar, "cal_"),
    form: value.form === null ? null : namedResource(value.form, "frm_"),
    prospect: contact(value.prospect),
    submissionId: value.submission_id === null ? null : id(value.submission_id, "sub_"),
    setterId: value.setter === null ? null : resourceId(value.setter, "mem_"),
    bookedById: value.booked_by === null ? null : resourceId(value.booked_by, "mem_"),
    channel: value.channel === null ? null : nonemptyText(value.channel, 250),
    bookedAt: timestamp(value.booked_at),
    updatedAt: timestamp(value.updated_at),
    timezone: nonemptyText(value.timezone, 100),
    urlParams: parseUrlParams(value.url_params),
    ...parseAnswers(value.answers),
    // A filtered list of unsupported answers cannot prove form deletion.
    ...(value.form === null && value.submission_id === null && Array.isArray(value.answers) &&
       value.answers.length === 0 && { emptyForm: true as const }),
  };
}

function parseActor(value: unknown): Actor | undefined {
  if (!isRecord(value)) return undefined;
  const type = token(value.type);
  if (!type) return undefined;
  return {
    type,
    memberId: type === "member" ? id(value.member_id, "mem_") : undefined,
    apiKeyId: type === "api_key" ? id(value.api_key_id, "key_") : undefined,
    reason: type === "system" ? token(value.reason) : undefined,
  };
}

const subjectPrefixes = { booking: "bkg_", submission: "sub_", prospect: "pro_", note: "not_" } as const;
type SubjectKind = keyof typeof subjectPrefixes;

function requireSubject(value: unknown, kind: SubjectKind, deleted = false) {
  if (!isRecord(value) || value.object !== kind || (value.deleted === true) !== deleted) {
    throw new Error("Invalid Calvana event subject");
  }
  const subjectId = id(value.id, subjectPrefixes[kind]);
  if (!subjectId) throw new Error("Invalid Calvana event subject");
  return { value, subjectId };
}

/** An event envelope has the same shape in webhook deliveries and the event log. */
export function parseCalvanaEvent(value: unknown): CalvanaEvent {
  if (!isRecord(value) || value.object !== "event" || value.api_version !== "v1") {
    throw new Error("Invalid Calvana event envelope");
  }
  const eventId = id(value.id, "evt_");
  const workspaceId = id(value.workspace_id, "wsp_");
  const occurredAt = timestamp(value.timestamp);
  const { type, test, revision, data } = value;
  if (
    !eventId ||
    !workspaceId ||
    occurredAt === undefined ||
    typeof test !== "boolean" ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof type !== "string" ||
    !eventTypePattern.test(type)
  ) {
    throw new Error("Invalid Calvana event envelope");
  }
  const envelope = {
    id: eventId,
    workspaceId,
    timestamp: occurredAt,
    revision,
    test,
    actor: parseActor(value.actor),
  };
  const subject = isRecord(data) ? data.object : undefined;

  if (contains(bookingEventTypes, type)) {
    const { value: bookingValue, subjectId } = requireSubject(subject, "booking");
    const previous = isRecord(data) ? data.previous : undefined;
    const booking = parseCalvanaBooking(bookingValue);
    const params = bookingValue.url_params;
    // A filtered key or a trimmed value must never look like an exact rebook.
    const exactCampaign = type === "booking.created" && isRecord(params) && Object.keys(params).length === 3 &&
      (["utm_source", "utm_medium", "utm_campaign"] as const).every((key) =>
        typeof params[key] === "string" && params[key] === booking.urlParams?.[key]);
    return {
      ...envelope,
      kind: "booking",
      type,
      subjectId,
      booking,
      ...(exactCampaign ? { exactCampaign: true as const } : {}),
      previous: previous === null ? null : isRecord(previous) ? bookingState(previous) : undefined,
    };
  }

  if (contains(submissionEventTypes, type)) {
    const deleted = type === "submission.deleted";
    const { value: submission, subjectId } = requireSubject(subject, "submission", deleted);
    return {
      ...envelope,
      kind: "submission",
      type,
      subjectId,
      submission: deleted
        ? { id: subjectId, deleted: true }
        : {
            id: subjectId,
            status: token(submission.status),
            createdAt: timestamp(submission.created_at),
            prospectId: resourceId(submission.prospect, "pro_"),
            form: namedResource(submission.form, "frm_"),
            bookingId: submission.booking_id === null ? null : id(submission.booking_id, "bkg_"),
            routedCalendar:
              submission.routed_calendar === null ? null : namedResource(submission.routed_calendar, "cal_"),
            qualified: submission.qualified === null ? null : boolean(submission.qualified),
            completedAt: submission.completed_at === null ? null : timestamp(submission.completed_at),
            updatedAt: timestamp(submission.updated_at),
            urlParams: parseUrlParams(submission.url_params),
          },
    };
  }

  if (contains(prospectEventTypes, type)) {
    const { value: prospect, subjectId } = requireSubject(subject, "prospect");
    return {
      ...envelope,
      kind: "prospect",
      type,
      subjectId,
      prospect: { id: subjectId, spam: boolean(prospect.spam), updatedAt: timestamp(prospect.updated_at) },
    };
  }

  if (contains(noteEventTypes, type)) {
    const deleted = type === "note.deleted";
    const { value: note, subjectId } = requireSubject(subject, "note", deleted);
    return {
      ...envelope,
      kind: "note",
      type,
      subjectId,
      note: deleted
        ? { id: subjectId, deleted: true }
        : {
            id: subjectId,
            prospectId: id(note.prospect_id, "pro_"),
            authorId: note.author === null ? null : resourceId(note.author, "mem_"),
            source: token(note.source),
            createdAt: timestamp(note.created_at),
            updatedAt: timestamp(note.updated_at),
            contentPresent: typeof note.content === "string" && note.content.length > 0,
            contentTruncated: boolean(note.truncated),
          },
    };
  }

  return { ...envelope, kind: "unknown", type };
}
