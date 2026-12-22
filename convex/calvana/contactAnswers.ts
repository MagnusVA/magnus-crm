import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { readLiveQueryRows } from "../lib/liveQueryBounds";
import { sha256Hex } from "../lib/secretBox";
import { createLock, matchesCommand } from "./commands";
import { answerIssue } from "./bookingHistory";
import { open } from "./api";
import { CONTACT_ANSWER_CONFLICT, PROSPECT_MISMATCH } from "./bookings";
import { parseCalvanaEvent, receiptOccurredAt, type CalvanaBooking } from "./events";
import { contactReviewRequired } from "./objects";
import { cutoffAt, setupAt } from "./routeHistory";

/** A retained create can be inspected only inside its original workspace. */
export async function retainedCreation(conn: Doc<"calvanaConnections">, row: Doc<"calvanaReceipts">) {
  if (row.tenantId !== conn.tenantId || row.workspaceId !== conn.workspaceId || !row.body ||
      row.baseline || row.type !== "booking.created") return;
  try {
    const raw = await open(conn, "event:" + row.eventId, row.body);
    const event = parseCalvanaEvent(JSON.parse(raw));
    if (event.kind === "booking" && !event.test && event.type === row.type && event.id === row.eventId &&
        event.workspaceId === row.workspaceId && event.subjectId === row.subjectId && event.revision === row.revision)
      return { raw, booking: event.booking, occurredAt: receiptOccurredAt(event) };
  } catch {
    // Missing or unreadable evidence must never be interpreted as a new person.
  }
}

function disputedIdentity(reason?: string) {
  return reason === "phone_match_new_email" || reason === "identity_conflict" ||
    reason === "The submitted identifiers match different people.";
}

export const contactHold = (row: Doc<"calvanaReceipts">) =>
  row.state === "held" && row.type === "booking.created" && !row.baseline && !row.proposal &&
  disputedIdentity(row.reason);

const legacyMismatch = "Submission and call do not match.";

// Older receipts used one reason for both routing and prospect mismatches.
// Recheck the sealed side against the same subject used by intake. Missing
// evidence cannot establish that this was only a routing problem.
async function legacyProspectConflict(ctx: QueryCtx, row: Doc<"calvanaReceipts">) {
  if (!row.body) return true;
  let event;
  try {
    event = parseCalvanaEvent(JSON.parse(await open(row, "event:" + row.eventId, row.body)));
  } catch {
    return true;
  }
  if (event.test || event.workspaceId !== row.workspaceId || event.id !== row.eventId ||
      event.subjectId !== row.subjectId || event.revision !== row.revision ||
      receiptOccurredAt(event) !== row.occurredAt || event.type !== row.type) return true;
  const booking = event.kind === "booking" && event.booking;
  const submission = event.kind === "submission" && event.submission;
  const id = booking ? booking.submissionId : submission && submission.bookingId;
  if (!id) return true;
  const tracked = await ctx.db.query("calvanaObjects").withIndex("by_tenantId_and_subjectId", q =>
    q.eq("tenantId", row.tenantId).eq("subjectId", id)).unique();
  if (!tracked || tracked.workspaceId !== row.workspaceId || tracked.deleted) return true;
  // Only the original applied counterpart can explain an old hold. A later
  // form update can replace its prospect, and the old body is gone.
  const first = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", q =>
      q.eq("tenantId", row.tenantId).eq("subjectId", id).eq("state", "applied")).first();
  if (!first || first.workspaceId !== row.workspaceId || first.baseline) return true;
  if (booking) return first.revision !== tracked.applied || first._creationTime >= row._creationTime ||
    !booking.prospect || (!!tracked.prospectId && tracked.prospectId !== booking.prospect.id);

  // A confirmation advances the booking revision without changing the
  // person. Compare the original call and the active slot, even after a move.
  if (!submission || !submission.prospectId || first.type !== "booking.created" ||
      !first.meetingId || !tracked.meetingId) return true;
  const original = await ctx.db.get("meetings", first.meetingId);
  const slot = first.meetingId === tracked.meetingId ? original : await ctx.db.get("meetings", tracked.meetingId);
  return !original || original.tenantId !== row.tenantId || original.calvanaBookingId !== id ||
    !slot || slot.tenantId !== row.tenantId || slot.calvanaBookingId !== id ||
    original.calvanaProspectId !== slot.calvanaProspectId ||
    (!!slot.calvanaProspectId && slot.calvanaProspectId !== submission.prospectId);
}

// Retry also records a scheduling review. Neither that approval nor Skip
// can settle conflicting contact details on a live booking or a form.
export async function contactReview(
  ctx: QueryCtx, row: Doc<"calvanaReceipts">,
): Promise<"phone" | "conflict" | undefined> {
  if (row.state !== "held" || row.baseline || row.proposal || row.waitingFor || row.type === "submission.deleted") return;
  if (row.reason === contactReviewRequired) return "conflict";
  if (row.type.startsWith("booking.") || row.type.startsWith("submission.")) {
    if (row.reason === PROSPECT_MISMATCH) return "conflict";
    if (row.reason === legacyMismatch && await legacyProspectConflict(ctx, row)) return "conflict";
  }
  if (row.type !== "booking.created" && !row.type.startsWith("submission.")) return;
  if (disputedIdentity(row.reason)) return row.reason === "phone_match_new_email" ? "phone" : "conflict";
  if (row.reason === CONTACT_ANSWER_CONFLICT ||
      row.reason === "invalid_identity_relationship" ||
      row.reason === "Review conflicting form identifiers." ||
      row.reason === "The form and booking identify different people." ||
      row.reason === "This Calvana prospect is already linked to someone else. Review the contact details.")
    return "conflict";
}

// Only a protected, unlinked live creation needs the separate history check.
export async function heldFormMismatch(ctx: QueryCtx, row: Doc<"calvanaReceipts">) {
  if (row.type !== "booking.created" || row.reason !== legacyMismatch || row.meetingId ||
      row.protectedDelivery || !row.body || await contactReview(ctx, row) !== "conflict") return false;
  // A correlated staff create may have failed later in book(), without
  // waitingFor. Look for the same associations as correlate(), read-only.
  let event;
  try {
    event = parseCalvanaEvent(JSON.parse(await open(row, "event:" + row.eventId, row.body)));
  } catch {
    return false;
  }
  if (event.kind !== "booking") return false;
  const { tenantId } = row;
  const direct = await readLiveQueryRows(ctx.db.query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", q =>
      q.eq("tenantId", tenantId).eq("providerBookingId", row.subjectId)), 50);
  if (direct.capped || direct.rows.some(c => c.eventId === event.id || matchesCommand(c, event))) return false;
  const { prospect, calendar } = event.booking;
  if (!event.actor?.apiKeyId || !prospect?.email || !calendar) return true;
  const lock = await sha256Hex(tenantId + ":" + createLock(calendar.id, prospect.email));
  const pending = await readLiveQueryRows(ctx.db.query("bookingCommands")
    .withIndex("by_tenantId_and_lock_and_createdAt", q => q.eq("tenantId", tenantId).eq("lock", lock)), 10);
  return !pending.capped && !pending.rows.some(c =>
    (c.state === "sending" || c.state === "uncertain") && matchesCommand(c, event));
}

// A later mapping can select an entirely different text answer. A roster
// change or an approval that retained the same question is harmless.
export async function originalHandleQuestion(
  ctx: QueryCtx, conn: Doc<"calvanaConnections">, formId?: string, bookedAt?: number,
) {
  if (!formId || !bookedAt || !conn.approvedAt) return false;
  const question = conn.mappings?.forms.find(f => f.formId === formId)?.handleQuestion;
  if (!question) return false;
  const prior = await setupAt(ctx, conn, bookedAt);
  if (!prior) return conn.approvedAt < bookedAt && !await setupAt(ctx, conn, conn.approvedAt);
  if (prior.changedAt === bookedAt || (prior.routes ? prior.routes.workspaceId !== conn.workspaceId :
      prior.changedAt !== conn.approvedAt)) return false;
  const saved = prior.mappings?.forms.filter(f => f.formId === formId);
  if (saved?.length !== 1 || saved[0].handleQuestion !== question) return false;
  const cutoff = await cutoffAt(ctx, conn, bookedAt);
  return !cutoff || cutoff.version < prior.version;
}

// The prospect on the invitation can supply an inherited email. Check the
// actual submitted value and display text against the mapped question.
export function contactAnswers(conn: Doc<"calvanaConnections">, b: CalvanaBooking, raw: unknown) {
  const missing = { email: false, phone: false, instagram: false };
  const forms = conn.catalog.forms.filter((f) => f.id === b.form?.id);
  const routes = conn.mappings?.forms.filter((f) => f.formId === b.form?.id);
  if (!b.form || !b.submissionId || !b.prospect || forms.length !== 1 || routes?.length !== 1 ||
      !isRecord(raw) || !Array.isArray(raw.answers)) return missing;
  const { questions } = forms[0];
  const handle = routes[0].handleQuestion;
  if (new Set(questions.map((q) => q.id)).size !== questions.length) return missing;
  const answers = raw.answers;
  function matches(type: "email" | "phone" | "text", expected: string | undefined) {
    const fields = questions.filter((q) => type === "text" ? q.id === handle :
      type === "email" ? q.contact === "email" : q.type === "phone");
    const question = fields[0];
    if (fields.length !== 1 || question.type !== type) return false;
    const entries = answers.filter((a) => isRecord(a) && a.question_id === question.id);
    if (entries.length !== 1 || answerIssue(entries, b, handle)) return false;
    const a = entries[0];
    if (a.type !== type || a.question_text !== question.text || typeof a.value !== "string" ||
        typeof a.text !== "string") return false;
    if (type === "text") return a.text.trim().length <= 256 && !!normalizeInstagramHandle(a.text);
    const normalize = type === "email" ? normalizeEmail : normalizePhone;
    const value = expected && normalize(expected);
    return !!value && (type !== "email" || !isPlaceholderEmail(value)) &&
      normalize(a.value) === value && normalize(a.text) === value;
  }
  return {
    email: matches("email", b.prospect.email),
    phone: matches("phone", b.prospect.phone),
    instagram: matches("text", undefined),
  };
}
