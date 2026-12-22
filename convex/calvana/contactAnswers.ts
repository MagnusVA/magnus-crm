import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { answerIssue } from "./bookingHistory";
import type { CalvanaBooking } from "./events";
import { cutoffAt, setupAt } from "./routeHistory";

export const contactHold = (row: Doc<"calvanaReceipts">) =>
  row.state === "held" && row.type === "booking.created" && !row.baseline && !row.proposal && (
    row.reason === "phone_match_new_email" || row.reason === "identity_conflict" ||
    row.reason === "The submitted identifiers match different people.");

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
