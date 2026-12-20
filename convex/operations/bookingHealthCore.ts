import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export async function buildBookingHealthIssues(
  ctx: QueryCtx,
  tenantId: Id<"tenants">,
) {
  const cutoff = Date.now() - 15 * 60 * 1000;
  const queued = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_tenantId_and_status_and_queuedAt", (q) =>
      q.eq("tenantId", tenantId)
        .eq("status", "queued")
        .gte("queuedAt", 0)
        .lt("queuedAt", cutoff),
    )
    .take(25);
  const legacy = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_tenantId_and_status_and_queuedAt", (q) =>
      q.eq("tenantId", tenantId).eq("status", "queued").eq("queuedAt", undefined),
    )
    .take(101);
  const failed = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_tenantId_and_status_and_receivedAt", (q) =>
      q.eq("tenantId", tenantId).eq("status", "failed"),
    )
    .take(25);
  const blocked = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_tenantId_and_status_and_receivedAt", (q) =>
      q.eq("tenantId", tenantId).eq("status", "blocked"),
    )
    .take(25);

  const calendlyIssues = [
    ...failed,
    ...queued,
    ...legacy.filter((receipt) => receipt.receivedAt < cutoff),
    ...blocked,
  ]
    .slice(0, 25)
    .map((receipt) => ({
      rawEventId: receipt.rawEventId,
      receivedAt: receipt.receivedAt,
      calendlyEventUri: receipt.inviteeUri,
      issue:
        receipt.status === "blocked"
          ? ("bookings_held" as const)
          : receipt.status === "failed"
            ? ("delivery_failed" as const)
            : ("unprocessed_invitee_created" as const),
      severity:
        receipt.status === "blocked" ? ("warning" as const) : ("error" as const),
    }));
  const waiting = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_state_and_receivedAt", q =>
      q.eq("tenantId", tenantId).eq("state", "pending").lt("receivedAt", cutoff))
    .take(25);
  const review = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_state_and_receivedAt", q =>
      q.eq("tenantId", tenantId).eq("state", "held"))
    .take(25);
  // Keep vendor payloads and rejection details inside the authorized editor.
  const calvanaIssues = [...waiting,...review].map(r=>({
    calvanaReceiptId:r._id, receivedAt:r.receivedAt,
    issue:r.state==="held" ? "bookings_held" as const : "unprocessed_calvana_event" as const,
    severity:r.state==="held" ? "warning" as const : "error" as const,
  }));
  if (!calvanaIssues.length) return calendlyIssues;
  return [...calendlyIssues,...calvanaIssues].sort((a,b)=>
    Number(a.severity!=="error") - Number(b.severity!=="error") || a.receivedAt-b.receivedAt,
  ).slice(0,25);
}
