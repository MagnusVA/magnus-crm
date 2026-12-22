import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { createLiveReadState, readLiveDocuments, readLiveQueryRows } from "../lib/liveQueryBounds";
import type { CalvanaBooking } from "./events";

export function objectState(ctx: Pick<QueryCtx, "db">, tenantId: Id<"tenants">, subjectId: string) {
  return ctx.db
    .query("calvanaObjects")
    .withIndex("by_tenantId_and_subjectId", (q) => q.eq("tenantId", tenantId).eq("subjectId", subjectId))
    .unique();
}

export const contactReviewRequired = "Review the contact on the original Calvana booking.";

type Subject = string | Doc<"calvanaObjects"> | undefined | null;

// An appointment does not convey access to the answers, original prospect
// or notes. The receipt reference survives a merge, deletion or review closure.
export async function contactRestricted(
  ctx: Pick<QueryCtx, "db">, tenantId: Id<"tenants">, ...subjects: Subject[]
) {
  for (const subject of new Set(subjects)) {
    if (!subject) continue;
    const row = typeof subject === "string" ? await objectState(ctx, tenantId, subject) : subject;
    if (row && (row.tenantId !== tenantId || row.contactReviewReceiptId)) return true;
  }
  return false;
}

// A previous meeting for this provider prospect is a reason to retain
// evidence. It does not establish that two contact records are the same.
export function latestProspectMeeting(ctx: QueryCtx, tenantId: Id<"tenants">, prospectId: string) {
  return ctx.db.query("meetings")
    .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
      q.eq("tenantId", tenantId).eq("calvanaProspectId", prospectId)).order("desc").first();
}

type ProspectHistory = {
  latest?: Doc<"meetings">;
  restricted: boolean;
  capped?: boolean;
};

// A prospect event is optional and an unmarked sibling may have moved more
// recently. Check each distinct invitation and form before using any slot.
export async function prospectHistory(
  ctx: QueryCtx, tenantId: Id<"tenants">, prospectId: string | undefined, ...subjects: Subject[]
): Promise<ProspectHistory> {
  if (await contactRestricted(ctx, tenantId, prospectId, ...subjects)) return { restricted: true };
  if (!prospectId) return { restricted: false };
  const budget = createLiveReadState();
  const history = await readLiveQueryRows(ctx.db.query("meetings")
    .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", q =>
      q.eq("tenantId", tenantId).eq("calvanaProspectId", prospectId))
    .order("desc"), 128, budget);
  if (history.capped) return { restricted: true, capped: true };
  const ids = new Set<string>();
  for (const slot of history.rows) {
    if (slot.calvanaBookingId) ids.add(slot.calvanaBookingId);
    if (slot.calvanaSubmissionId) ids.add(slot.calvanaSubmissionId);
  }
  const objects = await readLiveDocuments([...ids], id => objectState(ctx, tenantId, id), budget);
  if (objects.capped) return { restricted: true, capped: true };
  return { latest: history.rows[0], restricted: await contactRestricted(ctx, tenantId, ...objects.rows) };
}

type Scope = Pick<Doc<"calvanaConnections">, "tenantId" | "workspaceId">;

// Only an applied deletion of the original submission explains the two
// explicit nulls Calvana sends on subsequent invitation changes.
export async function appliedFormDeletion(ctx: QueryCtx, conn: Scope, m: Doc<"meetings">) {
  if (m.tenantId !== conn.tenantId || !m.calvanaSubmissionId || !m.calvanaFormId) return;
  const row = await objectState(ctx, conn.tenantId, m.calvanaSubmissionId);
  if (!row?.deleted || row.workspaceId !== conn.workspaceId || row.applied < 0 ||
      row.lastType !== "submission.deleted") return;
  const [receipt, duplicate] = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", q =>
      q.eq("tenantId", conn.tenantId).eq("subjectId", row.subjectId)
        .eq("state", "applied").eq("revision", row.applied)).take(2);
  if (receipt && !duplicate && !receipt.baseline && receipt.fromLog !== undefined &&
      receipt.type === row.lastType && receipt.workspaceId === conn.workspaceId &&
      receipt.occurredAt === row.lastEventAt) {
    return { formId: m.calvanaFormId, submissionId: m.calvanaSubmissionId,
      ...(row.setterReview && { setterReceiptId: row.setterReview.receiptId }),
      receipt: receipt._id, occurredAt: receipt.occurredAt };
  }
}

export type SlotContact = "unchanged" | "deleted" | "conflict";

// Match both ends of a change. A sibling can share a protected prospect,
// and the incoming submission can carry a restriction of its own.
export async function slotContact(
  ctx: QueryCtx, conn: Scope, m: Doc<"meetings">, b: CalvanaBooking,
): Promise<SlotContact> {
  if (m.tenantId !== conn.tenantId || m.calvanaBookingId !== b.id) return "conflict";
  if (m.calvanaProspectId === b.prospect?.id && m.calvanaFormId === b.form?.id &&
      m.calvanaSubmissionId === (b.submissionId ?? undefined)) return "unchanged";
  const history = await prospectHistory(ctx, conn.tenantId, m.calvanaProspectId,
    b.id, m.calvanaSubmissionId, b.prospect?.id, b.submissionId);
  if (!history.restricted) {
    // An approved setter handoff is scoped to this one submission. It
    // doesn't restrict other invitations from the final prospect. Keep the
    // binding here until the original form has a verified deletion.
    const form = m.calvanaSubmissionId && await objectState(ctx, conn.tenantId, m.calvanaSubmissionId);
    if (!form || !form.setterReview) return "unchanged";
    const booking = await objectState(ctx, conn.tenantId, b.id);
    if (form.workspaceId !== conn.workspaceId || booking?.workspaceId !== conn.workspaceId ||
        booking.heldReview?.kind !== "setter" || booking.heldReview.receiptId !== form.setterReview.receiptId)
      return "conflict";
  }
  if (!history.capped && m.calvanaProspectId === b.prospect?.id && b.emptyForm &&
      b.form === null && b.submissionId === null && await appliedFormDeletion(ctx, conn, m)) return "deleted";
  return "conflict";
}
