import { ConvexError } from "convex/values";
import { Migrations } from "@convex-dev/migrations";
import { components } from "../_generated/api";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { getCalvana } from "../lib/bookingProvider";
import { createLiveReadState, readLiveDocuments, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone, normalizeSocialHandle } from "../lib/normalization";
import { inspectBookingIdentity, isPlaceholderPollutedLead, type ResolveLeadIdentityArgs } from "../leads/identityResolution";
import { blockedHold, blockedIdentity, blockedReason } from "../pipeline/blocked";
import { getString, isRecord } from "../lib/payloadExtraction";
import { HISTORICAL_HOLD, isBefore } from "../pipeline/holdOrder";
import { inviteeFields } from "../pipeline/inviteeCreated";
import { deliveryMetadata, verifiedDelivery } from "../pipeline/deliveryMetadata";
import { contactAnswers, contactReview, originalHandleQuestion, retainedCreation } from "./contactAnswers";
import { bookingInputs, PROSPECT_MISMATCH } from "./bookings";
import type { CalvanaBooking } from "./events";
import { setupAt } from "./routeHistory";
import { contactReviewRequired, objectState } from "./objects";

type Creation = Doc<"calvanaReceipts">;
type Delivery = Doc<"webhookDeliveries">;
type Contacts = Pick<ResolveLeadIdentityArgs, "email" | "phone" | "socialHandle">;

const migrations = new Migrations<DataModel>(components.migrations);
const limit = 32;
const byteLimit = 1024 * 1024;
type Raw = Doc<"rawWebhookEvents">;

async function adoptionChecked(ctx: QueryCtx) {
  const adopt = "migrations:adoptWebhookDeliveryReceipts";
  const verify = "migrations:assertWebhookDeliveryReceipts";
  const status = await migrations.getStatus(ctx, { migrations: [adopt, verify] });
  const fill = status.find(s => s.name.endsWith(":adoptWebhookDeliveryReceipts"));
  const check = status.find(s => s.name.endsWith(":assertWebhookDeliveryReceipts"));
  return !!(fill?.isDone && fill.state === "success" && check?.isDone && check.state === "success" &&
    fill.latestEnd !== undefined && fill.latestEnd <= check.latestStart);
}

/** A receipt alone cannot establish complete coverage during Calendly adoption.
 * Check every outstanding body in reverse too. Processed legacy bodies need
 * either the completed rollout check or the same bounded audit here.
 */
export async function openCalendlyInvitations(
  ctx: QueryCtx, tenantId: Id<"tenants">, scope: "history" | "live" = "history",
) {
  const budget = createLiveReadState();
  const deliveries: Delivery[] = [];
  const rows: { delivery: Delivery; payload: Record<string, unknown> }[] = [];
  for (const status of ["queued", "failed", "blocked"] as const) {
    const page = await readLiveQueryRows(ctx.db.query("webhookDeliveries")
      .withIndex("by_tenantId_and_status_and_receivedAt", q => q.eq("tenantId", tenantId).eq("status", status)),
    limit - deliveries.length, budget, byteLimit);
    deliveries.push(...page.rows);
    if (page.capped) return { complete: false, rows };
  }

  const rawById = new Map<Raw["_id"], Raw>();
  // For a live queue check, include all active receipts (including those
  // with processed bodies) and all unprocessed bodies in reverse. Never
  // use it for an assertion about previously settled invitations.
  const checked = scope === "live" || await adoptionChecked(ctx);
  for (const processed of checked ? [false] : [false, true]) {
    const page = await readLiveQueryRows(ctx.db.query("rawWebhookEvents")
      .withIndex("by_tenantId_and_processed_and_eventType", q => q.eq("tenantId", tenantId)
        .eq("processed", processed).eq("eventType", "invitee.created")),
    limit - rawById.size, budget, byteLimit);
    if (page.capped) return { complete: false, rows };
    for (const raw of page.rows) rawById.set(raw._id, raw);
  }

  const invites = deliveries.filter(d => d.eventType === "invitee.created");
  const missing = invites.filter(d => !rawById.has(d.rawEventId));
  if (rawById.size + new Set(missing.map(d => d.rawEventId)).size > limit) return { complete: false, rows };
  const referenced = await readLiveDocuments(missing, d => ctx.db.get("rawWebhookEvents", d.rawEventId),
    budget, byteLimit);
  if (referenced.capped) return { complete: false, rows };
  for (const raw of referenced.rows) rawById.set(raw._id, raw);
  let complete = true;
  for (const delivery of invites) {
    const raw = rawById.get(delivery.rawEventId);
    const payload = raw && await verifiedDelivery(raw, delivery, "invitee.created");
    if (!payload) {
      complete = false;
      continue;
    }
    rawById.delete(delivery.rawEventId);
    if (delivery.status !== "blocked" || delivery.reason !== HISTORICAL_HOLD)
      rows.push({ delivery, payload });
  }
  // Every remaining unprocessed invitation is missing its open receipt.
  // Without a rollout assertion, check processed rows against settled receipts.
  for (const raw of rawById.values()) {
    if (!raw.processed) return { complete: false, rows };
    const { key } = await deliveryMetadata(raw);
    const found = await readLiveQueryRows(ctx.db.query("webhookDeliveries")
      .withIndex("by_tenantId_and_key", q => q.eq("tenantId", tenantId).eq("key", key)), 1, budget, byteLimit);
    const [delivery] = found.rows;
    if (found.capped || !delivery || !await verifiedDelivery(raw, delivery, "invitee.created")) return { complete: false, rows };
  }
  return { complete, rows };
}

// Keep the two states on one budget. Only a concrete predecessor in
// the bounded result can make an ordinary booking wait.
async function openCreations(ctx: QueryCtx, tenantId: Id<"tenants">) {
  const rows: Creation[] = [];
  const budget = createLiveReadState();
  for (const state of ["held", "pending"] as const) {
    const page = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_state_and_type_and_receivedAt", q =>
        q.eq("tenantId", tenantId).eq("state", state).eq("type", "booking.created")), limit - rows.length,
      budget, byteLimit);
    rows.push(...page.rows);
    if (page.capped) break;
  }
  return { rows, capped: budget.capped };
}

async function submitted(ctx: QueryCtx, conn: Doc<"calvanaConnections">, row: Creation, checkCoverage = false) {
  if (row.fromLog === undefined) return;
  const original = await retainedCreation(conn, row);
  if (!original || original.occurredAt !== row.occurredAt) return;
  const b = original.booking;
  if (!b.submissionId || !b.prospect) return;
  const form = await objectState(ctx, conn.tenantId, b.submissionId);
  if (form && (form.deleted || form.workspaceId !== conn.workspaceId)) return;
  const source = JSON.parse(original.raw).data.object;
  const verified = contactAnswers(conn, b, source);
  const question = conn.mappings?.forms.find(f => f.formId === b.form?.id)?.handleQuestion;
  const answer = verified.instagram && question && await originalHandleQuestion(ctx, conn, b.form?.id, b.bookedAt)
    ? b.answers?.find(a => a.id === question) : undefined;
  const contacts: Contacts = {
    email: verified.email ? b.prospect.email : undefined,
    phone: verified.phone ? b.prospect.phone : undefined,
    socialHandle: answer ? { platform: "instagram", rawValue: answer.value } : undefined,
  };
  if (!checkCoverage) return { booking: b, contacts };
  let handleChecked = !!answer;
  if (!question && b.bookedAt) {
    const setup = await setupAt(ctx, conn, b.bookedAt);
    const saved = setup?.mappings?.forms.filter(f => f.formId === b.form?.id);
    handleChecked = setup ? setup.changedAt < b.bookedAt && saved?.length === 1 && !saved[0].handleQuestion &&
      (!setup.routes || setup.routes.workspaceId === conn.workspaceId)
      : !!conn.approvedAt && conn.approvedAt < b.bookedAt;
  } else if (question && !answer && !b.truncated && Array.isArray(source.answers) &&
      !source.answers.some((a: unknown) => isRecord(a) && a.question_id === question)) {
    const field = conn.catalog.forms.find(f => f.id === b.form?.id)?.questions.find(q => q.id === question);
    handleChecked = field?.required === false && await originalHandleQuestion(ctx, conn, b.form?.id, b.bookedAt);
  }
  const complete = (!b.prospect.email || verified.email) && (!b.prospect.phone || verified.phone) && handleChecked;
  return { booking: b, contacts, complete };
}

// Resolve each strong key independently. The ordinary intake resolver can
// use inferred identifiers and return several candidates in a conflict.
// Neither proves that two different submissions name the same person.
async function orderOwner(ctx: QueryCtx, row: Creation | Delivery, input: Contacts) {
  const social = input.socialHandle;
  const value = social ? normalizeSocialHandle(social.rawValue ?? social.handle ?? "", social.platform) : input.email;
  if (!value) return { complete: false };
  const type = social?.platform ?? "email";
  const { tenantId } = row;
  try {
    const { match } = await inspectBookingIdentity(ctx, {
      ...input, tenantId, createdAt: row.occurredAt,
      identifierSource: "status" in row ? "calendly_booking" : "calvana_booking",
    });
    if (!match) return { complete: true };
    if (await isPlaceholderPollutedLead(ctx, match.lead._id)) return { complete: false };
    if (type !== "email" || match.lead.email !== value) {
      // The resolver already required every matching row to converge
      // through its same-tenant merge chain.
      const identifiers = await ctx.db.query("leadIdentifiers")
        .withIndex("by_tenantId_and_type_and_value", q => q.eq("tenantId", tenantId)
          .eq("type", type).eq("value", value)).take(17);
      if (identifiers.length > 16 || !identifiers.some(i => i.confidence === "verified")) return { complete: false };
    }
    return { complete: true, id: match.lead._id };
  } catch (error) {
    if (!blockedReason(error)) throw error;
    return { complete: false };
  }
}

// A phone can match a submitted key but never establishes ownership.
function directKeys(input: Contacts) {
  const keys = new Set<string>();
  const email = input.email && normalizeEmail(input.email);
  const phone = input.phone && normalizePhone(input.phone);
  const social = input.socialHandle;
  const handle = social && normalizeSocialHandle(social.rawValue ?? social.handle ?? "", social.platform);
  if (email && !isPlaceholderEmail(email)) keys.add("email:" + email);
  if (phone) keys.add("phone:" + phone);
  if (social && handle) keys.add(social.platform + ":" + handle);
  return { keys, email, phone, social, handle };
}

// A possible connection is enough to defer an ordinary booking. Keep
// intake's candidate set, including conflicting identities, independent
// of the stronger evidence required to tell an admin that a match exists.
async function contactKeys(ctx: QueryCtx, row: Creation | Delivery, input: Contacts): Promise<Set<string>> {
  const { keys, email, social, handle } = directKeys(input);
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
    const hold = blockedHold(error);
    const shared = hold?.cause === "shared_identifier" ? hold.matches : undefined;
    // A rejected alias on a polluted record can still name a candidate
    // in the hold alone. Keep it for ordering, never as proof of identity.
    for (const c of blockedIdentity(error)?.conflicts ?? hold?.matches ?? []) {
      if (c.via !== "phone") keys.add("person:" + c.leadId);
    }
    // A shared identifier stops the resolver before it returns the other
    // key's matches. Look up that one key separately for the intake wait.
    if (shared?.length && email && !isPlaceholderEmail(email) && social && handle) {
      const other = shared[0].via === "email" ? { socialHandle: social } : { email };
      for (const key of await contactKeys(ctx, row, other)) keys.add(key);
    }
  }
  return keys;
}

async function verifiedKeys(ctx: QueryCtx, row: Creation | Delivery, input: Contacts) {
  const { keys, email, phone, social, handle } = directKeys(input);
  let complete = (!input.phone || !!phone) && (!social || !!handle);
  if (email && !isPlaceholderEmail(email)) {
    const owner = await orderOwner(ctx, row, { email });
    if (owner.id) keys.add("person:" + owner.id);
    if (!owner.complete) complete = false;
  }
  if (social && handle) {
    const owner = await orderOwner(ctx, row, { socialHandle: social });
    if (owner.id) keys.add("person:" + owner.id);
    if (!owner.complete) complete = false;
  }
  return { keys, complete };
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

const unknownOrder = "Magnus couldn’t verify whether an earlier booking needs review. Keep this call on hold.";

// Review of one confirmed invitation has a specific destination. Unlike
// ordinary intake we must also check that person's keys, refuse incomplete
// open queues, and never use a partial form to supply a missing identity.
export async function liveOrderIssue(
  ctx: QueryCtx, conn: Doc<"calvanaConnections">, current: Creation, booking: CalvanaBooking,
  input: Contacts, person?: Doc<"leads">,
) {
  const own = await openCreations(ctx, conn.tenantId);
  if (own.capped || !await roomForIdentity(ctx)) return unknownOrder;
  const keys = await contactKeys(ctx, current, input);
  if (person) {
    keys.add("person:" + person._id);
    for (const key of directKeys({ email: person.email, phone: person.phone }).keys) keys.add(key);
    // A verified secondary phone can put a different invitation ahead of
    // this one. It can delay a review but cannot choose the guest.
    const aliases = await ctx.db.query("leadIdentifiers")
      .withIndex("by_leadId", q => q.eq("leadId", person._id)).take(33);
    if (aliases.length > 32 || aliases.some(a => a.tenantId !== conn.tenantId)) return unknownOrder;
    for (const a of aliases) {
      if (a.confidence === "verified" && a.type === "phone") keys.add("phone:" + a.value);
    }
  }
  async function overlaps(row: Creation | Delivery, other: Contacts) {
    const candidates = await contactKeys(ctx, row, other);
    return !candidates.size || [...candidates].some(k => keys.has(k));
  }
  for (const row of own.rows) {
    if (row._id === current._id || isBefore(current, row)) continue;
    if (!isBefore(row, current) || row.workspaceId !== conn.workspaceId || !await roomForIdentity(ctx)) return unknownOrder;
    const other = await submitted(ctx, conn, row, true);
    if (!other?.complete) return unknownOrder;
    if (row.subjectId === current.subjectId || booking.prospect?.id === other.booking.prospect?.id ||
        booking.submissionId === other.booking.submissionId || await overlaps(row, other.contacts))
      return "Review the earlier Calvana invitation for this contact first.";
  }
  if (!await roomForIdentity(ctx)) return unknownOrder;
  const other = await openCalendlyInvitations(ctx, conn.tenantId, "live");
  if (!other.complete) return unknownOrder;
  for (const { delivery, payload } of other.rows) {
    if (isBefore(current, delivery)) continue;
    if (!isBefore(delivery, current) || !await roomForIdentity(ctx)) return unknownOrder;
    const { effectivePhone, extractedIdentifiers } = await inviteeFields(ctx, conn.tenantId, payload);
    if (await overlaps(delivery, {
      email: getString(payload, "email"), phone: effectivePhone, socialHandle: extractedIdentifiers.socialHandle,
    })) return "Check the earlier Calendly invitation before applying this booking.";
  }
  if (!await roomForIdentity(ctx)) return unknownOrder;
}

// This is evidence for an admin reviewing a held creation. An empty result
// says nothing about completed bookings or permission to apply this one.
export async function earlierBookingIssue(
  ctx: QueryCtx, conn: Doc<"calvanaConnections">, current: Creation,
) {
  const original = await submitted(ctx, conn, current, true);
  if (!original) return unknownOrder;
  const currentKeys = await verifiedKeys(ctx, current, original.contacts);
  if (!currentKeys.keys.size) return unknownOrder;
  const own = await openCreations(ctx, conn.tenantId);
  let incomplete = own.capped || !currentKeys.complete || !original.complete;

  async function overlaps(row: Creation | Delivery, contacts: Contacts) {
    const earlier = await verifiedKeys(ctx, row, contacts);
    if (!earlier.complete || !earlier.keys.size) incomplete = true;
    return [...currentKeys.keys].some(key => earlier.keys.has(key));
  }
  for (const row of own.rows) {
    if (row._id === current._id || isBefore(current, row)) continue;
    if (!isBefore(row, current) || row.subjectId === current.subjectId) {
      incomplete = true;
      continue;
    }
    if (!await roomForIdentity(ctx)) return unknownOrder;
    const previous = await submitted(ctx, conn, row, true);
    if (!previous?.complete) incomplete = true;
    if (previous && await overlaps(row, previous.contacts))
      return "An earlier Calvana booking shares contact details or a person with this call. Review it first.";
  }

  if (!await roomForIdentity(ctx)) return unknownOrder;
  const other = await openCalendlyInvitations(ctx, conn.tenantId);
  if (!other.complete) incomplete = true;
  for (const { delivery, payload } of other.rows) {
    if (isBefore(current, delivery)) continue;
    if (!isBefore(delivery, current)) {
      incomplete = true;
      continue;
    }
    if (!await roomForIdentity(ctx)) return unknownOrder;
    const { effectivePhone, extractedIdentifiers } = await inviteeFields(ctx, conn.tenantId, payload);
    const email = getString(payload, "email");
    if (!email || isPlaceholderEmail(email)) incomplete = true;
    if (await overlaps(delivery, { email, phone: effectivePhone, socialHandle: extractedIdentifiers.socialHandle }))
      return "An earlier Calendly booking shares contact details or a person with this call. Review it first.";
  }
  return incomplete ? unknownOrder : undefined;
}

async function roomForIdentity(ctx: QueryCtx) {
  const budget = await ctx.meta.getTransactionMetrics();
  return budget.databaseQueries.remaining >= 1200 && budget.documentsRead.remaining >= 1500 &&
    budget.bytesRead.remaining >= 6 * 1024 * 1024;
}

/** The email queue runs first. Different-key waits are retried explicitly. */
export async function earlierContactDispute(
  ctx: QueryCtx,
  current: Creation | Delivery,
  invitee?: Contacts,
) {
  const conn = await getCalvana(ctx, current.tenantId);
  if (!conn) return false;
  const { rows } = await openCreations(ctx, current.tenantId);
  let keys: Set<string> | undefined;
  for (const row of rows) {
    if (!isBefore(row, current) || row.workspaceId !== conn.workspaceId || row.baseline || row.proposal ||
        row.waitingFor || row.meetingId || row.protectedDelivery ||
        ("subjectId" in current && row.subjectId === current.subjectId)) continue;
    if (row.state === "held" && !await contactReview(ctx, row)) continue;
    // Resolving an alias can follow merges. A pending form can also
    // require reading a prospect's earlier meetings. Leave room for the
    // ordinary writer when many such checks share one transaction.
    if (!await roomForIdentity(ctx)) break;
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
