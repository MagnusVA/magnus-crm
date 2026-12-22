import { ConvexError, v } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { action, internalQuery, type ActionCtx, type QueryCtx } from "../_generated/server";
import { createLiveReadState, readLiveDocuments, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { requireIdentity } from "../requireIdentity";
import { open, request } from "./api";
import { current } from "./appointmentReview";
import { checkedChange, fingerprint, retention, validCursor } from "./bookingHistory";
import { submissionMismatch } from "./bookings";
import { bookingFields, canonical } from "./cancellation";
import { CalvanaError, CalvanaResponseTooLarge } from "./client";
import { contactAnswers, heldFormMismatch, originalHandleQuestion } from "./contactAnswers";
import { parseCalvanaBooking, parseCalvanaEvent, receiptOccurredAt, type CalvanaEvent } from "./events";
import { retainedCreation } from "./inbox";
import { linkedPage } from "./linkedHistory";
import { objectState } from "./objects";

type Connection = Doc<"calvanaConnections">;
type Receipt = Doc<"calvanaReceipts">;
type Event = Extract<CalvanaEvent, { kind: "booking" | "submission" }>;
type Check = { label: string; value: string };
type Report = { summary: string; checks: Check[] };
const item = { id: v.id("calvanaReceipts") };
const mib = 1024 * 1024;
const changed = () => new ConvexError("The booking or form changed. Reopen the appointment and check again.");
const unresolved = "The original mismatch is unresolved. The booking is still on hold.";

async function receipts(ctx: QueryCtx, conn: Connection, subjectId: string) {
  return readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", q =>
      q.eq("tenantId", conn.tenantId).eq("subjectId", subjectId)), subjectId.startsWith("bkg_") ? 5 : 32, undefined, mib);
}

function matches(row: Receipt, event: CalvanaEvent) {
  return !row.baseline && row.fromLog !== undefined && !event.test &&
    event.workspaceId === row.workspaceId && event.subjectId === row.subjectId &&
    event.id === row.eventId && event.type === row.type && event.revision === row.revision &&
    receiptOccurredAt(event) === row.occurredAt;
}

// A different booking can set submission.bookingId, and a later form
// update can replace it. The booking receipt can outlive its meeting.
// A negative search remains inconclusive because applied bodies are gone.
async function otherBookings(
  ctx: QueryCtx, conn: Connection, b: { id: string; submission: string },
  form: Doc<"calvanaObjects"> | null,
) {
  const { tenantId } = conn;
  const budget = createLiveReadState();
  const calls = await readLiveQueryRows(ctx.db.query("meetings")
    .withIndex("by_tenantId_and_calvanaSubmissionId", q =>
      q.eq("tenantId", tenantId).eq("calvanaSubmissionId", b.submission)), 8, budget);
  // A booking may have written the link before either prospect was saved.
  // Check all retained creation sources, including snapshot imports. Without
  // the original meeting we cannot exclude a write, even on another prospect.
  const applied: Receipt[] = [];
  for (const type of ["booking.created", "booking.snapshot"]) {
    const result = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_type_and_receivedAt", q =>
        q.eq("tenantId", tenantId).eq("state", "applied").eq("type", type)),
      32 - applied.length, budget);
    applied.push(...result.rows);
    if (result.capped) break;
  }
  const meetings = await readLiveDocuments(applied, async row => {
    if (row.workspaceId !== conn.workspaceId || !row.meetingId) return null;
    const meeting = await ctx.db.get("meetings", row.meetingId);
    return meeting?.tenantId === tenantId && meeting.calvanaBookingId === row.subjectId ? meeting : null;
  }, budget);
  const links = meetings.rows.map(m => [m._id, m.calvanaBookingId, m.calvanaSubmissionId]);
  return {
    digest: await sha256Hex(canonical([calls.rows, applied, links, budget.capped])),
    linked: !!calls.rows.length || (!!form?.bookingId && form.bookingId !== b.id),
    capped: budget.capped,
    possible: budget.capped || meetings.rows.length !== applied.length ||
      meetings.rows.some(m => !m.calvanaSubmissionId || m.calvanaSubmissionId === b.submission),
  };
}

async function retainedUpdates(conn: Connection, rows: Receipt[]) {
  for (const row of rows) {
    if (row.baseline || row.fromLog === undefined) return false;
    if (!row.body) {
      if (row.type.startsWith("booking.") || row.state === "held" || row.state === "pending") return false;
      continue;
    }
    try {
      const event = parseCalvanaEvent(JSON.parse(await open(conn, "event:" + row.eventId, row.body)));
      if (!matches(row, event)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function local(ctx: QueryCtx, id: Receipt["_id"]) {
  const { row, conn, version, userId, active } = await current(ctx, id);
  if (!active || !conn.verifiedAt || !conn.approvedAt || conn.error ||
      !await heldFormMismatch(ctx, row)) throw changed();
  const object = await objectState(ctx, conn.tenantId, row.subjectId);
  if (object?.meetingId || object?.workspaceId !== conn.workspaceId || object.applied >= 0) throw changed();
  const creation = await retainedCreation(conn, row);
  if (!creation || !matches(row, parseCalvanaEvent(JSON.parse(creation.raw)))) throw changed();
  const b = creation.booking;
  if (!b.submissionId || !b.prospect || !b.form || !b.calendar) throw changed();

  const submissionId = b.submissionId;
  const [booking, submission, form, prospect] = await Promise.all([
    receipts(ctx, conn, row.subjectId), receipts(ctx, conn, b.submissionId),
    objectState(ctx, conn.tenantId, b.submissionId), objectState(ctx, conn.tenantId, b.prospect.id),
  ]);
  const other = await otherBookings(ctx, conn, { id: b.id, submission: submissionId }, form);
  const originalQuestion = await originalHandleQuestion(ctx, conn, b.form.id, b.bookedAt);
  const expected = { bookingId: b.id, formId: b.form.id, calendarId: b.calendar.id, prospectId: b.prospect.id };
  const issue = booking.capped || submission.capped ? "Too many updates to check together." :
    !form || form.workspaceId !== conn.workspaceId || (prospect && prospect.workspaceId !== conn.workspaceId) ||
    [...booking.rows, ...submission.rows].some(r => r.workspaceId !== conn.workspaceId)
      ? "The saved form or contact could not be verified in this workspace." :
    form.deleted || submission.rows.some(r => r.type === "submission.deleted") ? "The form was deleted or is awaiting deletion." :
    prospect?.deleted || prospect?.spam ? "The original contact is unavailable." :
    booking.rows[0]?._id !== row._id || !booking.rows.some(r => r.state === "pending" && r.revision > row.revision) ||
    booking.rows.at(-1)?.revision !== object.observed || submission.rows.at(-1)?.revision !== form.observed ||
    !await retainedUpdates(conn, [...booking.rows, ...submission.rows]) ? "An original update is missing or unreadable." :
    row.occurredAt <= Date.now() - retention ? "The booking is outside Calvana’s 30-day history." : null;
  // Recheck the admin, setup, queue and both mutable records
  // after all provider reads. Only sealed bodies leave this internal query.
  const stamp = await sha256Hex(canonical({
    userId, version, generation: conn.generation, workspace: conn.workspaceId, connection: conn._id,
    roster: conn.rosterAt, approved: conn.approvedAt, mappings: conn.mappings, forms: conn.catalog.forms,
    row, originalQuestion, object, booking, form, submission, prospect, other, issue,
  }));
  return {
    stamp, conn, origin: row.eventId, expected, issue, originalQuestion, submissionId,
    booking: booking.rows, submission: submission.rows, form,
    observed: object.observed, other,
    unsettled: form?.applied !== form?.observed || prospect?.applied !== prospect?.observed,
    mismatch: !!form && submissionMismatch(form, expected),
  };
}
type Local = Awaited<ReturnType<typeof local>>;
export const source = internalQuery({
  args: item,
  handler: (ctx, { id }) => local(ctx, id),
});

class IncompleteHistory extends Error {}
const incomplete = () => new IncompleteHistory("The available history does not match the retained updates.");
const large = () => new IncompleteHistory("The history exceeds the comparison limit.");

type Entry = { event: Event; raw: unknown; row: Receipt };

// Unknown portal fields invalidate the historical comparison. They do
// not affect independently verified current form or prospect differences.
async function bookingFingerprint(raw: unknown) {
  try {
    return (await fingerprint(raw)).hash;
  } catch {
    throw incomplete();
  }
}

// Calvana publishes each subject separately. Its list may omit events, and
// the order in which Magnus received them does not establish application order.
export async function subjectLog(
  ctx: ActionCtx, conn: Connection, subject: string, rows: Receipt[], limit: number, appliedPrefix = false,
) {
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let size = 0;
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const result = await linkedPage(ctx, conn, subject, cursor);
    size += new TextEncoder().encode(JSON.stringify(result)).length;
    if (size > 2 * mib || entries.length + result.data.length > limit) throw large();
    for (const raw of result.data) {
      const event = parseCalvanaEvent(raw);
      if ((event.kind !== "booking" && event.kind !== "submission") || event.subjectId !== subject ||
          event.workspaceId !== conn.workspaceId || event.test) throw incomplete();
      const row = rows[entries.length];
      if (!row || !matches(row, event) || entries.some(e =>
        e.event.id === event.id || e.event.revision >= event.revision)) throw incomplete();
      if (row.body) {
        const retained = JSON.parse(await open(conn, "event:" + row.eventId, row.body));
        const equal = event.kind === "booking"
          ? await bookingFingerprint(raw) === await bookingFingerprint(retained)
          : canonical(raw) === canonical(retained);
        if (!equal) throw incomplete();
      } else if ((event.kind === "booking" && !(appliedPrefix && row.state === "applied")) ||
          row.state === "pending" || row.state === "held") throw incomplete();
      entries.push({ event, raw, row });
    }
    cursor = result.next_cursor ?? undefined;
    if (!validCursor(cursor) || seen.has(cursor)) throw incomplete();
    if (!result.has_more) {
      if (!entries.length || entries.length !== rows.length) throw incomplete();
      return { entries, tail: async () => {
        const end = await linkedPage(ctx, conn, subject, cursor);
        return validCursor(end.next_cursor) && !end.has_more && end.data.length === 0;
      } };
    }
    seen.add(cursor);
  }
  throw large();
}

const resource = z.object({ id: z.string().min(1) });
const formRead = z.object({
  object: z.literal("submission"), id: z.string(), status: z.string(), booking_id: z.string().nullable(),
  form: resource, routed_calendar: resource.nullable(), prospect: resource, answers: z.array(z.unknown()),
});
const personRead = z.object({
  object: z.literal("prospect"), id: z.string(), spam: z.boolean(), first_name: z.string(),
  last_name: z.string(), email: z.string(), phone: z.string(),
});

export async function latest(ctx: ActionCtx, s: Pick<Local, "submissionId" | "conn"> & {
  expected: Pick<Local["expected"], "bookingId" | "prospectId">;
}) {
  const { expected, conn } = s;
  const get = async (kind: string, id: string) => {
    const raw = await request(ctx, conn, "/" + kind + "/" + encodeURIComponent(id), {
      history: true, maxResponseBytes: mib,
    });
    if (!isRecord(raw) || raw.id !== id || ("workspace_id" in raw && raw.workspace_id !== conn.workspaceId))
      throw incomplete();
    return raw;
  };
  const rawBooking = await get("bookings", expected.bookingId);
  const rawForm = await get("submissions", s.submissionId);
  const rawProspect = await get("prospects", expected.prospectId);
  const fields = bookingFields(rawBooking);
  const form = formRead.parse(rawForm);
  const prospect = personRead.parse(rawProspect);
  // Portal and resume links are temporary capabilities, never evidence.
  const { resume_url: _resume, ...stable } = rawForm;
  return {
    booking: parseCalvanaBooking(rawBooking), fields, form, prospect, stable,
    digest: await sha256Hex(canonical([fields, stable, rawProspect])),
  };
}

function earlier(label: string, ids: (string | undefined | null)[], expected: string): Check {
  const known = ids.filter((id): id is string => !!id);
  return { label, value: known.some(id => id !== expected) ? "Different in an earlier form update" :
    !known.length ? "No earlier value" : known.length !== ids.length ? "Missing from some updates" :
    "Matches the original booking" };
}

function projection({ event }: Entry) {
  if (event.kind !== "submission" || event.submission.deleted) throw incomplete();
  const sub = event.submission;
  return {
    bookingId: sub.bookingId ?? undefined, prospectId: sub.prospectId,
    formId: sub.form?.id, routedCalendarId: sub.routedCalendar?.id,
  };
}

type Snapshot = Awaited<ReturnType<typeof latest>>;

function currentReferences(s: Local, { booking: b, form: f }: Snapshot) {
  const { expected } = s;
  return f.status === "booked" && f.booking_id === expected.bookingId &&
    f.prospect.id === expected.prospectId && f.form.id === expected.formId &&
    f.routed_calendar?.id === expected.calendarId && b.submissionId === s.submissionId &&
    b.prospect?.id === expected.prospectId && b.form?.id === expected.formId && b.calendar?.id === expected.calendarId;
}

function currentForm(matches: boolean): Check {
  return { label: "Current form", value: matches ? "Matches the original booking references" :
    "The current booking and form do not both match the original" };
}

function contactCheck(submitted: unknown, prospect: Snapshot["prospect"]) {
  const matches = isRecord(submitted) && (["email", "phone", "first_name", "last_name"] as const)
    .every(key => submitted[key] === prospect[key]);
  const check = { label: "Original contact", value: prospect.spam ? "Marked as spam" :
    matches ? "Contact fields match the current prospect" : "Current contact fields differ or are incomplete" };
  return { matches: !prospect.spam && matches, check };
}

function compare(s: Local, calls: Entry[], forms: Entry[], current: Snapshot): Report {
  const { expected } = s;
  const first = calls[0];
  const last = calls.at(-1)!;
  if (first.event.kind !== "booking" || first.event.type !== "booking.created" || first.row.state !== "held" ||
      first.event.id !== s.origin || last.event.revision !== s.observed || !s.form) throw incomplete();
  const original = first.event.booking;
  const booked = eventObject(first.raw);
  const fields = bookingFields(booked);
  const answers = contactAnswers(s.conn, original, booked);
  const update = calls[1];
  const videoOnly = calls.length === 2 && update.row.state === "pending" && update.event.kind === "booking" &&
    update.event.type === "booking.updated" && update.event.actor?.reason === "conferencing" &&
    update.event.revision === first.event.revision + 1 && isRecord(update.raw) && isRecord(update.raw.data) &&
    !checkedChange(update.event, fields, bookingFields(update.raw.data.object), update.raw.data.previous);
  const { form: f, prospect: p } = current;
  const currentMatches = currentReferences(s, current);
  const rows = forms.filter(x => x.row.state === "applied");
  const lastForm = rows.at(-1);
  const previous = rows.slice(0, -1).map(projection);
  const final = lastForm && projection(lastForm);
  const settled = !s.unsettled && !!final && !!lastForm && lastForm.event.revision === s.form.applied &&
    lastForm.event.type === "submission.booked" && lastForm.event.kind === "submission" &&
    lastForm.event.submission.status === "booked" && lastForm.event.revision === forms.at(-1)?.event.revision &&
    final.bookingId === expected.bookingId && final.prospectId === expected.prospectId &&
    final.formId === expected.formId && final.routedCalendarId === expected.calendarId &&
    s.form.bookingId === final.bookingId && s.form.prospectId === final.prospectId &&
    s.form.formId === final.formId && s.form.routedCalendarId === final.routedCalendarId;
  const differs = previous.filter(row => submissionMismatch(row, expected));
  const otherBooking = previous.some(row => row.bookingId && row.bookingId !== expected.bookingId);
  const otherProspect = previous.some(row => row.prospectId && row.prospectId !== expected.prospectId);
  const contact = contactCheck(fields.prospect, p);
  const sameAnswers = canonical(f.answers) === canonical(fields.answers) &&
    canonical(current.fields.answers) === canonical(fields.answers);
  const sameBooking = canonical(bookingFields(eventObject(last.raw))) === canonical(current.fields);
  // Applied form receipts have no body or application clock. A matching
  // provider event identifies a possible explanation, never the execution
  // order or the precise state the original writer observed.
  const checks: Check[] = [
    { label: "Saved form", value: s.mismatch ? "Still differs from the original booking" :
      settled ? "Matches the original booking now" : "The latest update is unverified" },
    currentForm(currentMatches),
    earlier("Earlier prospect", previous.map(r => r.prospectId), expected.prospectId),
    earlier("Earlier calendar", previous.map(r => r.routedCalendarId), expected.calendarId),
    earlier("Earlier form", previous.map(r => r.formId), expected.formId),
    earlier("Earlier booking", previous.map(r => r.bookingId), expected.bookingId),
    { label: "Other calls", value: s.other.linked || otherBooking ? "Another booking was linked to this form" :
      s.other.capped ? "Too many records to rule out an earlier booking link" :
      s.other.possible ? "An earlier booking may have changed the form link" :
      "The saved history cannot rule out an earlier booking link" },
    contact.check,
    { label: "Email answer", value: answers.email ? "Matches the original booking" : "Unverified" },
    { label: "Phone answer", value: answers.phone ? "Matches the original booking" : "Unverified" },
    { label: "Instagram answer", value: answers.instagram && s.originalQuestion && sameAnswers
      ? "Same answer and original question" : "Unverified" },
    { label: "Pending update", value: videoOnly && sameBooking ? "Video meeting became ready" :
      "The latest invitation or update needs a separate check" },
    { label: "Original evidence", value: "Magnus did not keep the contents or processing times of applied form updates." },
  ];
  const routing = !s.other.linked && !s.other.possible && !otherBooking && !otherProspect && differs.length > 0 &&
    previous.every(r => r.prospectId === expected.prospectId) && settled && currentMatches && !p.spam &&
    rows.length === forms.length && sameBooking && sameAnswers && contact.matches && s.originalQuestion && videoOnly;
  const summary = otherProspect ? "An earlier form update named a different prospect. The original mismatch is unresolved." :
    routing ? "An earlier form or calendar differed. That could explain the hold, but the exact cause is unresolved." :
    unresolved;
  return { summary, checks };
}

function eventObject(raw: unknown) {
  if (!isRecord(raw) || !isRecord(raw.data) || !isRecord(raw.data.object)) throw incomplete();
  return raw.data.object;
}

function unavailable(value: string): Report {
  return { summary: unresolved, checks: [{ label: "History", value }] };
}

async function inspect(ctx: ActionCtx, s: Local): Promise<Report> {
  if (s.issue) return unavailable(s.issue);
  // Missing log events rule out an explanation of the old hold. Two
  // independent current reads can still show a disagreement today.
  const partial = (error: unknown) => {
    if (error instanceof IncompleteHistory) return error;
    throw error;
  };
  const calls = await subjectLog(ctx, s.conn, s.expected.bookingId, s.booking, 5).catch(partial);
  const forms = await subjectLog(ctx, s.conn, s.submissionId, s.submission, 32).catch(partial);
  const before = await latest(ctx, s);
  const after = await latest(ctx, s);
  const callQuiet = calls instanceof IncompleteHistory || await calls.tail();
  const formQuiet = forms instanceof IncompleteHistory || await forms.tail();
  if (!callQuiet || !formQuiet || before.digest !== after.digest)
    return unavailable("The booking, contact or form changed during the check. Check again.");
  if (!(calls instanceof IncompleteHistory) && !(forms instanceof IncompleteHistory))
    return compare(s, calls.entries, forms.entries, after);
  const failure = calls instanceof IncompleteHistory ? calls : forms;
  const report = unavailable(failure instanceof IncompleteHistory ? failure.message : incomplete().message);
  if (!currentReferences(s, after)) report.checks.push(currentForm(false));
  const held = s.booking.find(row => row.eventId === s.origin);
  const creation = held && await retainedCreation(s.conn, held);
  if (creation) {
    // Only the verified original prospect matters here. A legacy portal
    // link cannot affect a comparison of the contact fields.
    const original = eventObject(JSON.parse(creation.raw));
    const contact = contactCheck(original.prospect, after.prospect);
    if (!contact.matches) report.checks.push(contact.check);
  }
  return report;
}

export const check = action({
  args: item,
  returns: v.object({ summary: v.string(), checks: v.array(v.object({ label: v.string(), value: v.string() })) }),
  handler: async (ctx, { id }): Promise<Report> => {
    await requireIdentity(ctx);
    const read = (): Promise<Local> => ctx.runQuery(internal.calvana.formHistory.source, { id });
    const before = await read();
    let result: Report;
    try {
      result = await inspect(ctx, before);
    } catch (error) {
      result = unavailable(error instanceof IncompleteHistory ? error.message :
        error instanceof CalvanaResponseTooLarge ? "The response was too large to check." :
        error instanceof CalvanaError && error.status === 429 ? "Calvana is busy. Try again later." :
        "Calvana’s booking and form records could not be verified.");
    }
    // Even a partial result or an upstream error requires current admin access.
    if ((await read()).stamp !== before.stamp) throw changed();
    return result;
  },
});
