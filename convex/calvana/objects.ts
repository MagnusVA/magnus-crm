import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export function objectState(ctx: Pick<QueryCtx, "db">, tenantId: Id<"tenants">, subjectId: string) {
  return ctx.db
    .query("calvanaObjects")
    .withIndex("by_tenantId_and_subjectId", (q) => q.eq("tenantId", tenantId).eq("subjectId", subjectId))
    .unique();
}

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
