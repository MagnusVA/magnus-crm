import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { getCalvana } from "../lib/bookingProvider";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone, normalizeSocialHandle } from "../lib/normalization";
import { inspectBookingIdentity, type ResolveLeadIdentityArgs } from "../leads/identityResolution";
import { blockedIdentity, blockedReason } from "../pipeline/blocked";
import { isBefore } from "../pipeline/holdOrder";
import { contactAnswers, contactReview, originalHandleQuestion, retainedCreation } from "./contactAnswers";
import { bookingInputs, PROSPECT_MISMATCH } from "./bookings";
import type { CalvanaBooking } from "./events";
import { contactReviewRequired, objectState } from "./objects";

type Creation = Doc<"calvanaReceipts">;
type Delivery = Doc<"webhookDeliveries">;
type Contacts = Pick<ResolveLeadIdentityArgs, "email" | "phone" | "socialHandle">;

// Keep the two states on one budget. Only a concrete predecessor in
// the bounded result can make an ordinary booking wait.
async function openCreations(ctx: QueryCtx, tenantId: Id<"tenants">) {
  const rows: Creation[] = [];
  const budget = createLiveReadState();
  for (const state of ["held", "pending"] as const) {
    const page = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_type_and_receivedAt", q =>
        q.eq("tenantId", tenantId).eq("state", state).eq("type", "booking.created")), 32 - rows.length,
      budget, 1024 * 1024);
    rows.push(...page.rows);
    if (page.capped) break;
  }
  return rows;
}

async function submitted(ctx: QueryCtx, conn: Doc<"calvanaConnections">, row: Creation) {
  if (row.fromLog === undefined) return;
  const original = await retainedCreation(conn, row);
  if (!original || original.occurredAt !== row.occurredAt) return;
  const b = original.booking;
  if (!b.submissionId || !b.prospect) return;
  const form = await objectState(ctx, conn.tenantId, b.submissionId);
  if (form && (form.deleted || form.workspaceId !== conn.workspaceId)) return;
  const verified = contactAnswers(conn, b, JSON.parse(original.raw).data.object);
  const question = conn.mappings?.forms.find(f => f.formId === b.form?.id)?.handleQuestion;
  const answer = verified.instagram && question && await originalHandleQuestion(ctx, conn, b.form?.id, b.bookedAt)
    ? b.answers?.find(a => a.id === question) : undefined;
  const contacts: Contacts = {
    email: verified.email ? b.prospect.email : undefined,
    phone: verified.phone ? b.prospect.phone : undefined,
    socialHandle: answer ? { platform: "instagram", rawValue: answer.value } : undefined,
  };
  return { booking: b, contacts };
}

// Equal submitted keys are a reason to wait. Only a direct email or social
// match can also connect different keys through the same current person.
// In particular a phone candidate is never evidence of ownership.
async function contactKeys(ctx: QueryCtx, row: Creation | Delivery, input: Contacts) {
  const keys = new Set<string>();
  const email = input.email && normalizeEmail(input.email);
  const phone = input.phone && normalizePhone(input.phone);
  const social = input.socialHandle;
  const handle = social && normalizeSocialHandle(social.rawValue ?? social.handle ?? "", social.platform);
  if (email && !isPlaceholderEmail(email)) keys.add("email:" + email);
  if (phone) keys.add("phone:" + phone);
  if (social && handle) keys.add(social.platform + ":" + handle);
  if ((!email || isPlaceholderEmail(email)) && !handle) return keys;
  try {
    const { match, conflicts } = await inspectBookingIdentity(ctx, {
      email, socialHandle: social, tenantId: row.tenantId, createdAt: row.occurredAt,
      identifierSource: "status" in row ? "calendly_booking" : "calvana_booking",
    });
    if (match) keys.add("person:" + match.lead._id);
    for (const c of conflicts ?? []) keys.add("person:" + c.leadId);
  } catch (error) {
    if (!blockedReason(error)) throw error;
    for (const c of blockedIdentity(error)?.conflicts ?? []) keys.add("person:" + c.leadId);
  }
  return keys;
}

// Only consult the full booking after the two invitations share a verified
// key. An inherited or placeholder address can trigger a hold in intake,
// but it cannot, by itself, connect these bookings.
async function pendingDispute(ctx: QueryCtx, conn: Doc<"calvanaConnections">, b: CalvanaBooking) {
  const route = conn.mappings?.forms.find(f => f.formId === b.form?.id);
  try {
    const { identity, submission } = await bookingInputs(ctx, conn, b, route);
    const { match, conflicts } = await inspectBookingIdentity(ctx, identity);
    if (conflicts?.length) return true;
    if (submission && submission.leadId && submission.leadId !== match?.lead._id) return true;
    const prior = await ctx.db.query("meetings")
      .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", q =>
        q.eq("tenantId", conn.tenantId).eq("calvanaProspectId", b.prospect!.id)).first();
    if (!prior || prior.createdAt > identity.createdAt) return false;
    const deal = await ctx.db.get("opportunities", prior.opportunityId);
    return !!deal && deal.tenantId === conn.tenantId && deal.leadId !== match?.lead._id;
  } catch (error) {
    const reason = blockedReason(error);
    if (reason) return reason === "identity_conflict" || reason === "phone_match_new_email" ||
      reason === "invalid_identity_relationship";
    if (!(error instanceof ConvexError) || typeof error.data !== "string" || !error.data.startsWith("Hold: "))
      throw error;
    return error.data === "Hold: " + PROSPECT_MISMATCH || error.data === "Hold: " + contactReviewRequired;
  }
}

/** The email queue runs first. Different-key waits are retried explicitly. */
export async function earlierContactDispute(
  ctx: QueryCtx,
  current: Creation | Delivery,
  invitee?: Contacts,
) {
  const conn = await getCalvana(ctx, current.tenantId);
  if (!conn) return false;
  const rows = await openCreations(ctx, current.tenantId);
  let keys: Set<string> | undefined;
  for (const row of rows) {
    if (!isBefore(row, current) || row.workspaceId !== conn.workspaceId || row.baseline || row.proposal ||
        row.waitingFor || row.meetingId || row.protectedDelivery ||
        ("subjectId" in current && row.subjectId === current.subjectId)) continue;
    if (row.state === "held" && !await contactReview(ctx, row)) continue;
    // Resolving an alias can follow merges. A pending form can also
    // require reading a prospect's earlier meetings. Leave room for the
    // ordinary writer when many such checks share one transaction.
    const budget = await ctx.meta.getTransactionMetrics();
    if (budget.databaseQueries.remaining < 1200 || budget.documentsRead.remaining < 1500 ||
        budget.bytesRead.remaining < 6 * 1024 * 1024) break;
    const original = await submitted(ctx, conn, row);
    if (!original) continue;
    if (!keys) {
      const input = "status" in current ? invitee : (await submitted(ctx, conn, current))?.contacts;
      if (!input) return false;
      keys = await contactKeys(ctx, current, input);
      if (!keys.size) return false;
    }
    const earlier = await contactKeys(ctx, row, original.contacts);
    if (![...keys].some(key => earlier.has(key))) continue;
    if (row.state === "held" || await pendingDispute(ctx, conn, original.booking)) return true;
  }
  return false;
}
