import { v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { normalizeEmail, normalizePhone } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { request, seal } from "./api";
import { bookingFieldIssue, fingerprint, retention } from "./bookingHistory";
import { bookingFields, canonical, deliveryDigest } from "./cancellation";
import { contactAnswers } from "./contactAnswers";
import { contact as parseContact, type CalvanaBooking } from "./events";
import { latest, subjectLog } from "./formHistory";
import { bookingSlot, heldTransitionIssue, type HistoryEntry } from "./linkedHistory";
import { transferStep } from "./transferHistory";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type Entry = Awaited<ReturnType<typeof subjectLog>>["entries"][number];
export type ReviewKind = "cancel" | "setter" | "person" | "transfer";
export type HistorySource = {
  kind: ReviewKind; conn: Connection; stamp: string; booking: Receipt[]; submission: Receipt[];
};
export const historyProof = v.object({
  stamp: v.string(), digest: v.string(), original: v.string(), booking: v.array(v.string()),
  submission: v.array(v.string()), earlierProspect: v.optional(v.string()),
  sealedSetterPhone: v.optional(v.string()),
});
export type HistoryProof = Infer<typeof historyProof>;

// Only fixed, value-free explanations are safe to show to a Booking admin.
export class ReviewIssue extends Error {}
export function requireReview(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ReviewIssue(message);
}

const history = "Check the booking changes and their order in Calvana. The saved history could not be verified.";
const changed = "Calvana changed during the check. Reopen the appointment and try again.";
const contact = "The booked form, contact and invitation did not all agree.";
const earlier = "The earlier form could not be tied to the setter on this booking.";
const digest = (v: unknown) => sha256Hex(canonical(v));

async function verifyChanges(s: HistorySource, entries: Entry[]) {
  const changes: HistoryEntry[] = [];
  const seen = new Set<string>();
  for (const { event, raw } of entries) {
    requireReview(event.kind === "booking" && isRecord(raw) && !seen.has(event.type), history);
    const { fields, previous } = await fingerprint(raw);
    const b = event.booking;
    const handle = s.conn.mappings?.forms.find(f => f.formId === b.form?.id)?.handleQuestion;
    requireReview(!bookingFieldIssue(fields, b, handle) && !b.guestCount && !b.truncated, history);
    const next = { event, fields, previous, actor: raw.actor, complete: true };
    const prior = changes.at(-1);
    if (!prior) {
      requireReview(event.type === "booking.created" && event.actor?.type === "prospect" && b.bookedById === null, history);
    }
    if (event.type === "booking.host_changed") {
      requireReview(prior && s.kind !== "cancel" && event.actor?.type === "member" &&
        !seen.has("booking.host_joined") && !seen.has("booking.prospect_joined") &&
        event.timestamp < b.endAt! && transferStep(s.conn, prior, next, false), history);
    } else {
      const joined = seen.has("booking.host_joined") || seen.has("booking.prospect_joined");
      requireReview(["booking.created", "booking.updated", "booking.confirmed", "booking.cancelled",
        "booking.host_joined", "booking.prospect_joined", "booking.outcome_recorded"].includes(event.type) &&
        !heldTransitionIssue(next, prior, joined), history);
      if (event.type === "booking.outcome_recorded" && b.attendance === "conducted") {
        requireReview(seen.has("booking.host_joined") && seen.has("booking.prospect_joined") &&
          b.outcome?.recordedAt && b.outcome.recordedAt >= prior!.event.timestamp, history);
      }
      if (event.type === "booking.outcome_recorded" && b.attendance === "no_show_prospect")
        requireReview(!seen.has("booking.prospect_joined"), history);
      if (event.type === "booking.cancelled") {
        requireReview(!joined && s.kind === "cancel" && s.conn.catalog.members.filter(m =>
          m.active && m.id === event.actor?.memberId).length === 1, history);
      }
    }
    seen.add(event.type);
    changes.push(next);
  }
  const last = changes.at(-1)!;
  const transfer = changes.find(c => c.event.type === "booking.host_changed")?.event;
  if (transfer && transfer.timestamp >= transfer.booking.startAt!) {
    // A replacement host can take over after the slot starts. Require both
    // joins after that change, the new host's own join, and the automatic
    // completed-call report. Never infer ownership from the clock alone.
    const joins = changes.filter(c => c.event.type === "booking.host_joined" || c.event.type === "booking.prospect_joined");
    requireReview(joins.length === 2 && joins.every(c => c.event.timestamp > transfer.timestamp &&
      c.event.timestamp < transfer.booking.endAt!) && last.event.type === "booking.outcome_recorded" &&
      last.event.booking.attendance === "conducted", history);
  }
  requireReview(s.kind === "cancel" ? last.event.type === "booking.cancelled" :
    last.fields.status === "scheduled" && (s.kind !== "transfer" || seen.has("booking.host_changed")), history);
  return { first: changes[0], last };
}

function formObject(entry: Entry) {
  const { raw } = entry;
  requireReview(isRecord(raw) && isRecord(raw.data) && isRecord(raw.data.object), contact);
  return raw.data.object;
}

// A partial can predate the phone question. Once supplied, the profile,
// stored answer and display text must agree with the original setter.
// Only a returning guest needs this additional evidence.
function setterPhone(conn: Connection, b: CalvanaBooking, partials: Entry[], prior: Record<string, unknown>) {
  const current = parseContact(prior);
  const phone = current?.phone && normalizePhone(current.phone);
  const questions = conn.catalog.forms.find(f => f.id === b.form?.id)?.questions.filter(q => q.type === "phone");
  if (!phone || !current || prior.phone !== phone || questions?.length !== 1) return;
  let corroborated = false;
  for (const entry of partials) {
    const fields = formObject(entry);
    if (!isRecord(fields.prospect) || !Array.isArray(fields.answers)) return;
    const answers = fields.answers.filter(a => isRecord(a) &&
      (a.question_id === questions[0].id || a.type === "phone"));
    if (!corroborated && !answers.length && (fields.prospect.phone == null || fields.prospect.phone === "")) continue;
    if (fields.prospect.phone !== phone || answers.length !== 1 || answers[0].truncated !== false ||
        ![answers[0].text, answers[0].value].every(v => typeof v === "string" && /^\+?[\d .()-]+$/.test(v)) ||
        !contactAnswers(conn, { ...b, prospect: current }, fields).phone) return;
    corroborated = true;
  }
  return corroborated ? phone : undefined;
}

// Calvana derives the booking and submission IDs from the same object. A
// setter can fill in a partial form, then hand it to a different prospect.
// A timestamp, an email match or a reused form link alone cannot prove this.
async function verifyForm(
  ctx: ActionCtx, s: HistorySource, first: HistoryEntry, entries: Entry[],
  current: Awaited<ReturnType<typeof latest>>,
) {
  const { booking: b } = first.event;
  const last = entries.at(-1)!;
  const { event } = last;
  const booked = formObject(last);
  const { form, prospect } = current;
  const answers = contactAnswers(s.conn, b, first.fields);
  requireReview(b.form && b.submissionId === "sub_" + b.id.slice(4) && b.prospect && b.calendar &&
    event.kind === "submission" && event.type === "submission.booked" && event.actor?.type === "prospect" &&
    event.timestamp === first.event.timestamp && event.revision === first.event.revision &&
    event.submission.bookingId === b.id && event.submission.form?.id === b.form.id &&
    event.submission.prospectId === b.prospect.id && event.submission.status === "booked" &&
    event.submission.routedCalendar?.id === b.calendar.id && form.routed_calendar?.id === b.calendar.id &&
    form.status === "booked" && form.booking_id === b.id && form.prospect.id === b.prospect.id &&
    form.form.id === b.form.id && !prospect.spam && answers.email && answers.phone && answers.instagram, contact);
  for (const key of ["prospect", "answers", "setter", "channel"]) {
    requireReview(canonical(booked[key]) === canonical(first.fields[key]) &&
      canonical(booked[key]) === canonical(current.stable[key]), contact);
  }
  const original = first.fields.prospect;
  requireReview(isRecord(original) && (["first_name", "last_name", "email", "phone"] as const).every(
    key => original[key] === prospect[key]) && !s.conn.catalog.members.some(
    m => normalizeEmail(m.email) === normalizeEmail(prospect.email)), contact);

  const setter = s.kind === "setter";
  const member = s.conn.catalog.members.filter(m => m.active && m.id === b.setterId);
  const email = member.length === 1 && normalizeEmail(member[0].email);
  const question = s.conn.catalog.forms.find(f => f.id === b.form!.id)?.questions.filter(q => q.contact === "email");
  const saved = booked.setter;
  if (setter) requireReview(email && question?.length === 1 && question[0].type === "email" &&
    isRecord(saved) && typeof saved.email === "string" && normalizeEmail(saved.email) === email, earlier);
  else requireReview(b.setterId === null, contact);
  let earlierProspect: string | undefined;
  let abandoned = false;
  let previousAt = 0;
  for (const entry of entries.slice(0, -1)) {
    const e = entry.event;
    const fields = formObject(entry);
    requireReview(e.kind === "submission" && e.submission.form?.id === b.form.id && e.submission.prospectId &&
      e.submission.bookingId === null && e.submission.status === "partial" &&
      e.timestamp > Date.now() - retention && e.timestamp >= previousAt && e.timestamp < b.bookedAt! &&
      (e.type === "submission.created" || e.type === "submission.completed" ||
        (e.type === "submission.abandoned" && !abandoned)), contact);
    abandoned ||= e.type === "submission.abandoned";
    previousAt = e.timestamp;
    if (!setter) {
      requireReview(e.submission.prospectId === b.prospect.id, contact);
      continue;
    }
    earlierProspect ??= e.submission.prospectId;
    const answers = Array.isArray(fields.answers) ? fields.answers.filter(a =>
      isRecord(a) && a.question_id === question![0].id) : [];
    const [a] = answers;
    requireReview(earlierProspect !== b.prospect.id && e.submission.prospectId === earlierProspect &&
      canonical(fields.setter) === canonical(saved) && isRecord(fields.prospect) &&
      typeof fields.prospect.email === "string" && normalizeEmail(fields.prospect.email) === email &&
      answers.length === 1 && a.type === "email" && a.question_text === question![0].text &&
      a.truncated === false && typeof a.value === "string" && typeof a.text === "string" &&
      normalizeEmail(a.value) === email && normalizeEmail(a.text) === email, earlier);
  }
  if (setter) {
    requireReview(earlierProspect, earlier);
    const prior = await request(ctx, s.conn, "/prospects/" + encodeURIComponent(earlierProspect),
      { history: true, maxResponseBytes: 512 * 1024 });
    requireReview(isRecord(prior) && prior.object === "prospect" && prior.id === earlierProspect &&
      (!("workspace_id" in prior) || prior.workspace_id === s.conn.workspaceId) && prior.spam === false &&
      typeof prior.email === "string" && normalizeEmail(prior.email) === email, earlier);
    const direct = s.conn.mappings?.calendars.some(c => c.calendarId === b.calendar!.id && c.programId === null);
    const phone = direct && setterPhone(s.conn, b, entries.slice(0, -1), prior);
    return { earlierProspect, ...(phone && { sealedSetterPhone: await seal(s.conn, "setter:" + s.stamp, phone) }) };
  }
  return {};
}

export async function readHeldHistory(ctx: ActionCtx, s: HistorySource): Promise<HistoryProof> {
  const { conn, stamp, booking, submission } = s;
  const id = booking[0].subjectId;
  const deadline = Date.now() + 45_000;
  const calls = await subjectLog(ctx, conn, id, booking, 12, s.kind === "transfer");
  const { first, last } = await verifyChanges(s, calls.entries);
  let setter: Pick<HistoryProof, "earlierProspect" | "sealedSetterPhone"> = {};
  let current: string;
  let forms: Awaited<ReturnType<typeof subjectLog>> | undefined;
  if (submission.length) {
    forms = await subjectLog(ctx, conn, submission[0].subjectId, submission, 16);
    const expected = { bookingId: id, prospectId: first.event.booking.prospect!.id };
    const fresh = await latest(ctx, { conn, expected, submissionId: submission[0].subjectId });
    requireReview(canonical(fresh.fields) === canonical(last.fields), changed);
    setter = await verifyForm(ctx, s, first, forms.entries, fresh);
    current = fresh.digest;
  } else {
    const raw = await request(ctx, conn, "/bookings/" + encodeURIComponent(id), {
      history: true, maxResponseBytes: 1024 * 1024,
    });
    requireReview(canonical(bookingFields(raw)) === canonical(last.fields), changed);
    current = await digest(last.fields);
  }
  requireReview((!forms || await forms.tail()) && await calls.tail() && Date.now() < deadline, changed);
  const fingerprints = (entries: Entry[]) => Promise.all(entries.map(e => deliveryDigest(e.raw)));
  return {
    stamp, digest: current, original: await bookingSlot(first.event.booking),
    booking: await fingerprints(calls.entries), submission: await fingerprints(forms?.entries ?? []),
    ...setter,
  };
}
