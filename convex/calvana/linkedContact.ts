import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import { isPlaceholderEmail, normalizeEmail, normalizePhone, normalizeSocialHandle } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { answerIssue, bookingFieldIssue } from "./bookingHistory";
import { canonical } from "./cancellation";
import { createLock } from "./commands";
import { repeatedContactEmail, type CalvanaBooking } from "./events";
import { objectState, retainedCreation } from "./inbox";
import type { LinkedState } from "./linkedHistory";
import { cutoffAt, setupAt } from "./routeHistory";
import { effectiveHosts, rosterWindow } from "./rosterHistory";

type Connection = Doc<"calvanaConnections">;
type Fields = Record<string, unknown>;
const checkForm = "Check the original form, its question types and its approved calendar.";
const checkAnswers = "Check the submitted answers, their display text and the prospect’s contact details.";
const checkIdentity = "Verify the email, phone and saved Instagram contact on the original person.";
const checkWork = "Resolve any competing bookings and outstanding requests for this person first.";

function displayMatches(type: string, value: unknown, text: unknown) {
  if (type === "checkbox") return typeof value === "boolean" && text === (value ? "Yes" : "No");
  if (type === "multi_select" || ((type === "dropdown" || type === "multiple_choice") && Array.isArray(value)))
    return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && !!v.trim()) &&
      text === value.join(", ");
  return typeof value === "string" && value === text;
}

export function contactFormDigest(conn: Connection, b: CalvanaBooking) {
  return sha256Hex(canonical(conn.catalog.forms.filter((f) => f.id === b.form?.id)));
}

export function taggedContact(fields: Fields, question?: string) {
  if (!question || !Array.isArray(fields.answers) || !isRecord(fields.prospect) ||
      !isRecord(fields.url_params) || fields.setter !== null || fields.booked_by !== null || fields.channel !== null)
    return false;
  const params = fields.url_params;
  const email = fields.prospect.email;
  const normalized = typeof email === "string" && normalizeEmail(email);
  const answers = fields.answers.filter(a => isRecord(a) && a.question_id === question);
  const [answer] = answers;
  // This only classifies the answer. Direct ownership and campaign checks are separate.
  return typeof email === "string" && !!normalized && !isPlaceholderEmail(normalized) &&
    email === email.trim() && !normalizeInstagramHandle(email) &&
    answers.length === 1 && answer.type === "text" && answer.truncated === false &&
    typeof answer.value === "string" && answer.value === answer.text && answer.value !== email &&
    answer.value.toLowerCase() === email.toLowerCase() && !normalizeInstagramHandle(answer.value) &&
    Object.keys(params).length === 3 && ["utm_source", "utm_medium", "utm_campaign"].every(k =>
      typeof params[k] === "string" && params[k].trim().length > 0);
}

// The shared validator still checks every booking and answer field. Only
// the configured Instagram interpretation has a separate proof here.
export function contactFormIssue(conn: Connection, fields: Fields, b: CalvanaBooking, tagged = false) {
  const issue = bookingFieldIssue(fields, b);
  if (issue) return issue.message;
  if (fields.channel !== null || fields.booked_by !== null || fields.setter !== null ||
      !isRecord(fields.url_params) || (!tagged && Object.keys(fields.url_params).length))
    return "Check the booking source and campaign before reviewing this cancellation.";
  const forms = conn.catalog.forms.filter((f) => f.id === b.form?.id);
  const routes = conn.mappings?.forms.filter((r) => r.formId === b.form?.id);
  const [form] = forms;
  const question = routes?.[0]?.handleQuestion;
  // A prospect can start the form days before choosing a slot.
  const started = typeof fields.created_at === "string" ? Date.parse(fields.created_at) : NaN;
  if (forms.length !== 1 || !form.live || !b.submissionId || !b.calendar || !b.bookedAt ||
      !form.calendars.includes(b.calendar.id) || !(Date.parse(form.updatedAt) <= started && started <= b.bookedAt) ||
      routes?.length !== 1 || !question || !Array.isArray(fields.answers) || !isRecord(fields.prospect) ||
      new Set(form.questions.map((q) => q.id)).size !== form.questions.length) return checkForm;
  if (tagged ? !taggedContact(fields, question) : !repeatedContactEmail(fields, question)) return checkAnswers;
  const email = b.prospect?.email && normalizeEmail(b.prospect.email);
  const phone = b.prospect?.phone && normalizePhone(b.prospect.phone);
  if (!email || !phone) return checkAnswers;
  const answered = new Set<string>();
  for (const a of fields.answers) {
    const q = form.questions.find((q) => q.id === a.question_id);
    if (!q || q.type !== a.type || q.text !== a.question_text) return checkForm;
    if (a.value === null) continue;
    if (!displayMatches(q.type, a.value, a.text)) return checkAnswers;
    if (q.contact !== "none" && q.contact !== "") {
      if (!["email", "first_name", "last_name"].includes(q.contact) || q.id === question ||
          typeof a.value !== "string" || (q.contact === "email"
            ? normalizeEmail(a.value) !== email : a.value !== fields.prospect[q.contact])) return checkAnswers;
    }
    if ((q.type === "email" && normalizeEmail(a.value) !== email) ||
        (q.type === "phone" && normalizePhone(a.value) !== phone)) return checkAnswers;
    answered.add(q.id);
  }
  if (form.questions.some((q) => q.required && !answered.has(q.id))) return checkForm;
}

// A displayed handle from the same import is only a consistency check.
// Require independent, unambiguous ownership of both direct contacts.
export async function contactIdentifiers(ctx: QueryCtx, state: LinkedState, email: string, phone: string) {
  const { lead, meeting } = state;
  const { tenantId } = lead;
  const saved = await ctx.db.query("leadIdentifiers").withIndex("by_leadId", (q) =>
    q.eq("leadId", lead._id)).take(4);
  if (saved.length > 3 || saved.some((r) => r.tenantId !== tenantId ||
      r.sourceMeetingId !== meeting._id || r.source !== "calvana_booking" ||
      !["email", "phone", "instagram"].includes(r.type))) return;
  for (const type of ["email", "phone", "instagram"] as const) {
    const value = type === "phone" ? phone : email;
    const owners = await ctx.db.query("leadIdentifiers").withIndex("by_tenantId_and_type_and_value", (q) =>
      q.eq("tenantId", tenantId).eq("type", type).eq("value", value)).take(2);
    const local = saved.filter((r) => r.type === type);
    if (type === "instagram" && !owners.length && !local.length) continue;
    if (owners.length !== 1 || local.length !== 1 || owners[0]._id !== local[0]._id ||
        local[0].confidence !== (type === "instagram" ? "inferred" : "verified") ||
        (type === "phone" ? normalizePhone(local[0].rawValue) : normalizeEmail(local[0].rawValue)) !== value) return;
  }
  return saved;
}

export async function materializedCreate(
  ctx: QueryCtx, conn: Connection, command: Doc<"bookingCommands">, separateFrom?: Doc<"opportunities">["_id"],
) {
  const { tenantId, workspaceId } = conn;
  const { eventId, providerBookingId } = command;
  if (!eventId || !providerBookingId || !command.keyId) return false;
  const rows = await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_eventId", (q) =>
    q.eq("tenantId", tenantId).eq("eventId", eventId)).take(2);
  const [row] = rows;
  if (rows.length !== 1 || row.workspaceId !== workspaceId || row.subjectId !== providerBookingId ||
      row.baseline || row.type !== "booking.created" || row.state !== "applied" || !row.meetingId) return false;
  const tracking = await objectState(ctx, tenantId, providerBookingId);
  if (tracking?.workspaceId !== workspaceId || !tracking.meetingId || tracking.linkedConflict ||
      tracking.applied < row.revision || tracking.applied !== tracking.observed) return false;
  if (!separateFrom) return true;
  // Only an unrelated, completed create can release the email/calendar lock.
  if (command.provider !== "calvana" || command.operation !== "create" || command.state !== "sent" ||
      tracking.deleted || tracking.driftReceiptId || tracking.transferReceiptId) return false;
  const original = await ctx.db.get("meetings", row.meetingId);
  if (original?.tenantId !== tenantId || original.bookingProvider !== "calvana" ||
      original.calvanaBookingId !== providerBookingId || original.opportunityId === separateFrom ||
      (command.opportunityId && command.opportunityId !== original.opportunityId) ||
      (command.meetingId && command.meetingId !== row.meetingId)) return false;
  if (tracking.meetingId === row.meetingId) return true;
  const current = await ctx.db.get("meetings", tracking.meetingId);
  return current?.tenantId === tenantId && current.bookingProvider === "calvana" &&
    current.calvanaBookingId === providerBookingId && current.opportunityId === original.opportunityId;
}

// A response can precede its webhook. Even a create with an assigned
// booking ID can still affect this person through the same phone number.
export async function outstandingContactRequest(
  ctx: QueryCtx, conn: Connection, state: Pick<LinkedState, "obj" | "meeting" | "deal">, rawEmail: string, phone: string,
  proposal?: { instagram: string },
) {
  const { tenantId } = conn;
  const { obj, meeting, deal } = state;
  const calendars = conn.mappings!.calendars;
  if (calendars.length > 50) return true;
  const locks = new Set(await Promise.all([obj.subjectId, ...calendars.map((c) =>
    createLock(c.calendarId, rawEmail))].map((lock) => sha256Hex(tenantId + ":" + lock))));
  locks.add("single-use:" + deal._id);
  const room = createLiveReadState(ctx);
  for (const status of ["sending", "uncertain"] as const) {
    const active = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_state", (q) => q.eq("tenantId", tenantId).eq("state", status)), 50, room);
    if (active.capped || active.rows.some((c) => c.operation === "create" || (c.lock && locks.has(c.lock)) ||
        c.opportunityId === deal._id || c.meetingId === meeting._id || c.providerBookingId === obj.subjectId ||
        (!c.opportunityId && !c.meetingId && !c.providerBookingId))) return true;
  }
  if (proposal) {
    // A successful POST supplies a booking ID. Only correlation with a
    // receipt supplies an event ID. Check unmatched creates directly,
    // then check retained pending and held creations below.
    if (await ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_provider_and_state_and_operation_and_eventId", q =>
        q.eq("tenantId", tenantId).eq("provider", "calvana").eq("state", "sent")
          .eq("operation", "create").eq("eventId", undefined)).first()) return true;
  } else {
    const sent = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_provider_and_state_and_updatedAt", (q) =>
        q.eq("tenantId", tenantId).eq("provider", "calvana").eq("state", "sent")), 50, room);
    if (sent.capped) return true;
    for (const c of sent.rows) {
      if (c.operation === "create" && !await materializedCreate(ctx, conn, c)) return true;
    }
  }
  // A held historical creation can have already released its identity key.
  const email = normalizeEmail(rawEmail);
  const budget = createLiveReadState();
  for (const status of ["held", "pending"] as const) {
    const receipts = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_type_and_receivedAt", (q) =>
        q.eq("tenantId", tenantId).eq("state", status).eq("type", "booking.created")), 32, budget, 1024 * 1024);
    if (receipts.capped) return true;
    for (const row of receipts.rows) {
      if (row.workspaceId !== conn.workspaceId) continue;
      const saved = await retainedCreation(conn, row);
      if (!saved) return true;
      const { booking: competing } = saved;
      const prospect = competing.prospect;
      if (!prospect || prospect.id === meeting.calvanaProspectId ||
          (meeting.calvanaSubmissionId && competing.submissionId === meeting.calvanaSubmissionId)) return true;
      const otherEmail = prospect.email && normalizeEmail(prospect.email);
      const otherPhone = prospect.phone && normalizePhone(prospect.phone);
      if ((!otherEmail && !otherPhone) || otherEmail === email || otherPhone === phone) return true;
      if (proposal) {
        // Even an unmarked event can omit the mapped answer. This check
        // has no full submission read, so require the retained answer.
        if (competing.submissionId && !competing.form) return true;
        const routes = conn.mappings!.forms.filter(f => f.formId === competing.form?.id);
        if (routes.length > 1) return true;
        const question = routes[0]?.handleQuestion;
        if (question) {
          const answer = competing.answers?.find(a => a.id === question);
          if (!answer || answer.value.length > 256 ||
              answerIssue(JSON.parse(saved.raw).data.object.answers, competing, question) ||
              normalizeSocialHandle(answer.value, "instagram") === proposal.instagram) return true;
        }
      }
    }
  }
  return false;
}

export async function contactEvidence(ctx: QueryCtx, conn: Connection, state: LinkedState, b: CalvanaBooking) {
  const { lead, deal, meeting: m, baselineAt } = state;
  const { tenantId } = conn;
  const setup = await setupAt(ctx, conn, baselineAt);
  if (!m.calvanaCalendarId || !b.calendar || !b.host) return checkForm;
  const window = await rosterWindow(ctx, conn, m.calvanaCalendarId, baselineAt, "historicalCancellation");
  const route = conn.mappings?.forms.find((f) => f.formId === m.calvanaFormId);
  const routes = setup?.mappings?.forms.filter((f) => f.formId === m.calvanaFormId);
  if (!route?.handleQuestion || !setup || setup.selected !== "calvana" || setup.paused ||
      (setup.invalidatedAt !== undefined && setup.invalidatedAt <= baselineAt) ||
      setup.routes?.workspaceId !== conn.workspaceId ||
      (setup.routes.generation !== conn.generation &&
        (window?.before?.generation !== conn.generation || window.before.setupId !== setup._id)) ||
      routes?.length !== 1 || routes[0].handleQuestion !== route.handleQuestion ||
      !setup.routes.forms.some((f) => f.id === m.calvanaFormId && f.calendars.includes(b.calendar!.id)) ||
      !window || ((window.before || window.after) && b.calendar.id !== m.calvanaCalendarId) ||
      !effectiveHosts(setup, m.calvanaCalendarId, window.before)?.includes(b.host.id))
    return checkForm;
  const cutoff = await cutoffAt(ctx, conn, baselineAt);
  if (cutoff && cutoff.version >= setup.version) return checkForm;
  const raw = b.prospect?.email;
  const email = raw && normalizeEmail(raw);
  const phone = b.prospect?.phone && normalizePhone(b.prospect.phone);
  if (!email || !phone || !lead.email || !lead.phone || email !== normalizeEmail(lead.email) ||
      phone !== normalizePhone(lead.phone) || lead.socialHandles?.length !== 1 ||
      lead.socialHandles[0].type !== "instagram" ||
      normalizeSocialHandle(lead.socialHandles[0].handle, "instagram") !== email ||
      deal.source !== "calvana" || deal.qualifiedBy || b.bookedAt !== m.createdAt) return checkIdentity;
  const identifiers = await contactIdentifiers(ctx, state, email, phone);
  const people = await ctx.db.query("leads").withIndex("by_tenantId_and_email", (q) =>
    q.eq("tenantId", tenantId).eq("email", email)).take(2);
  const deals = await ctx.db.query("opportunities").withIndex("by_tenantId_and_leadId", (q) =>
    q.eq("tenantId", tenantId).eq("leadId", lead._id)).take(2);
  const calls = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
    q.eq("tenantId", tenantId).eq("calvanaProspectId", b.prospect!.id)).take(2);
  const submissions = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaSubmissionId", (q) =>
    q.eq("tenantId", tenantId).eq("calvanaSubmissionId", b.submissionId!)).take(2);
  if (!identifiers || people.length !== 1 || people[0]._id !== lead._id ||
      deals.length !== 1 || deals[0]._id !== deal._id ||
      calls.length !== 1 || calls[0]._id !== m._id || submissions.length !== 1 || submissions[0]._id !== m._id ||
      await ctx.db.query("slackQualificationEvents").withIndex("by_tenantId_and_leadId_and_submittedAt", (q) =>
        q.eq("tenantId", tenantId).eq("leadId", lead._id)).first() ||
      await ctx.db.query("slackQualificationEvents").withIndex("by_tenantId_and_opportunityId", (q) =>
        q.eq("tenantId", tenantId).eq("opportunityId", deal._id)).first() ||
      await ctx.db.query("leadGenProspects").withIndex("by_tenantId_and_leadId", (q) =>
        q.eq("tenantId", tenantId).eq("leadId", lead._id)).first()) return checkIdentity;
  if (await outstandingContactRequest(ctx, conn, state, raw, phone)) return checkWork;
  return { identifiers, email, phone, setup };
}
