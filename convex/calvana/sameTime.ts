import { v, type ObjectType } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalQuery, type QueryCtx } from "../_generated/server";
import { issuedWhileSelected } from "../lib/bookingProvider";
import { currentSlot } from "../lib/bookingSlots";
import { createLiveReadState, readLiveDocuments, readLiveQueryRows } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { positionOf } from "../pipeline/bookingTargets";
import { verifiedDelivery } from "../pipeline/deliveryMetadata";
import {
  activeGrant, canonicalInvitee, canonicalMember, pendingReplacement, sameInvitationUris, sameTimePair,
} from "./legacyCancellation";
import { prospectHistory } from "./objects";
import { availableScope, scope } from "./upcoming";

type Meeting = Doc<"meetings">;
type Deal = Doc<"opportunities">;

// Count the retained invitation bodies against the same budget as the
// index scans, including when a person has calls on several other deals.
const limit = 2 * 1024 * 1024;
export function invitationReads() {
  const state = createLiveReadState();
  return {
    state,
    async rows<T>(query: AsyncIterable<T>, cap: number) {
      if (state.capped) return [];
      return (await readLiveQueryRows(query, cap, state, limit)).rows;
    },
    async documents<K, T>(keys: K[], load: (key: K) => Promise<T | null>) {
      return (await readLiveDocuments(keys, load, state, limit)).rows;
    },
  };
}
type Reads = ReturnType<typeof invitationReads>;

function stopped<R extends string>(reason: R) {
  return { reason };
}

function boundTo(call: Meeting, deal: Deal, receipt: Doc<"webhookDeliveries">) {
  // Adoption recorded only the meeting. A normal delivery records all three.
  return receipt.status === "applied" && receipt.eventType === "invitee.created" &&
    receipt.tenantId === call.tenantId && receipt.inviteeUri === call.calendlyInviteeUri &&
    receipt.eventUri === call.calendlyEventUri && receipt.meetingId === call._id &&
    (receipt.opportunityId === deal._id || (receipt.generation === 0 && !receipt.opportunityId)) &&
    (receipt.leadId === deal.leadId || (receipt.generation === 0 && !receipt.leadId));
}

// A replacement can have a different event, invitee and deal. Its creation
// payload still names the original. Don't derive uniqueness from the dialog.
async function otherCallsAgree(ctx: QueryCtx, read: Reads, earlier: Meeting, leadId: Id<"leads">, occurredAt: number) {
  const { tenantId } = earlier;
  const deals = await read.rows(ctx.db.query("opportunities").withIndex("by_tenantId_and_leadId", q =>
    q.eq("tenantId", tenantId).eq("leadId", leadId)), 8);
  for (const deal of deals) {
    const slots = await read.rows(ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt", q =>
      q.eq("opportunityId", deal._id)), 8);
    for (const slot of slots) {
      if (slot.tenantId !== tenantId) return false;
      if (slot._id === earlier._id || slot.bookingProvider === "calvana" || slot.createdAt < occurredAt) continue;
      if (!slot.calendlyEventUri || !slot.calendlyInviteeUri ||
          !sameInvitationUris(slot.calendlyEventUri, slot.calendlyInviteeUri)) return false;
      const created = (await read.rows(ctx.db.query("webhookDeliveries")
        .withIndex("by_tenantId_and_eventUri", q =>
          q.eq("tenantId", tenantId).eq("eventUri", slot.calendlyEventUri)), 8))
        .filter(r => r.eventType === "invitee.created");
      if (created.length !== 1 || !boundTo(slot, deal, created[0])) return false;
      const [raw] = await read.documents([created[0].rawEventId], id => ctx.db.get("rawWebhookEvents", id));
      const body = raw?.processed && await verifiedDelivery(raw, created[0], "invitee.created");
      if (!body || body.old_invitee === earlier.calendlyInviteeUri ||
          (body.old_invitee !== null && !canonicalInvitee(body.old_invitee))) return false;
    }
  }
  return !read.state.capped;
}

// The status check needs an untouched invitation. An attendance record
// doesn't change the name or phone on the original creation, though.
export async function retainedInvitation(
  ctx: QueryCtx, read: Reads, call: Meeting, deal: Deal, bookedAt: number, purpose: "status" | "history",
) {
  const checked = await checkRetained(ctx, read, call, deal, bookedAt, purpose);
  if (!("reason" in checked)) return checked;
}

async function checkRetained(
  ctx: QueryCtx, read: Reads, call: Meeting, deal: Deal, bookedAt: number, purpose: "status" | "history",
) {
  const { tenantId, calendlyEventUri: event, calendlyInviteeUri: invitee } = call;
  if (deal.tenantId !== tenantId || deal._id !== call.opportunityId ||
      !event || !invitee || !sameInvitationUris(event, invitee)) return stopped("record");
  const status = purpose === "status";
  const cap = status ? 1 : 8;
  const relevant = (d: Doc<"webhookDeliveries">) => status ||
    (d.eventType !== "invitee_no_show.created" && d.eventType !== "invitee_no_show.deleted");
  const receipts = (await read.rows(ctx.db.query("webhookDeliveries").withIndex("by_tenantId_and_eventUri", q =>
    q.eq("tenantId", tenantId).eq("eventUri", event)), cap)).filter(relevant);
  const recipients = (await read.rows(ctx.db.query("webhookDeliveries")
    .withIndex("by_tenantId_and_inviteeUri_and_status", q =>
      q.eq("tenantId", tenantId).eq("inviteeUri", invitee)), cap)).filter(relevant);
  const [receipt] = receipts;
  if (read.state.capped) return stopped("limit");
  if (!receipts.length && !recipients.length) return stopped("receiptMissing");
  // Adopted meetings used processing time instead of the webhook clock.
  if (receipts.length !== 1 || recipients.length !== 1 ||
      receipt._id !== recipients[0]._id || !boundTo(call, deal, receipt) ||
      !Number.isFinite(receipt.occurredAt) || receipt.occurredAt >= bookedAt || receipt.occurredAt > call.createdAt ||
      (receipt.generation !== 0 && receipt.occurredAt !== call.createdAt)) return stopped("invitation");
  // Legacy payloads can be indexed by the event itself or any nested invitee.
  const bodies = [];
  const types = ["invitee.created", "invitee.canceled"];
  if (status) types.push("invitee_no_show.created", "invitee_no_show.deleted");
  for (const eventType of types) {
    bodies.push(...await read.rows(ctx.db.query("rawWebhookEvents")
      .withIndex("by_tenantId_and_eventType_and_calendlyEventUri", q =>
        q.eq("tenantId", tenantId).eq("eventType", eventType)
          .gte("calendlyEventUri", event).lt("calendlyEventUri", event + "0")), 1));
  }
  if (read.state.capped) return stopped("limit");
  if (!bodies.length) return stopped("bodyMissing");
  if (bodies.length !== 1 || !bodies[0].processed) return stopped("invitation");
  const original = await verifiedDelivery(bodies[0], receipt, "invitee.created");
  if (!original || original.old_invitee !== null || original.new_invitee != null || original.rescheduled === true)
    return stopped("invitation");
  return { receipt, raw: bodies[0], original };
}

// Two records already prove ambiguity. Charge both to the shared read
// budget without asking the bounded reader to probe for a third record.
async function* firstTwo<T>(query: AsyncIterable<T>) {
  let count = 0;
  for await (const row of query) {
    yield row;
    if (++count === 2) return;
  }
}

// The status check confirms the original host with Calendly inside this
// organization. Missing CRM links can be corroborated there. Conflicting
// links must be resolved first. Imports still require invitationHost.
async function observationHost(
  ctx: QueryCtx, read: Reads, call: Meeting, deal: Deal, original: Record<string, unknown>,
) {
  const { tenantId, assignedCloserId } = call;
  const slot = original.scheduled_event;
  if (!isRecord(slot)) return stopped("hostOriginal");
  const memberships = slot.event_memberships;
  let retained: string | undefined;
  if (memberships !== undefined) {
    if (!Array.isArray(memberships) || memberships.length !== 1 || !isRecord(memberships[0]) ||
        !canonicalMember(memberships[0].user)) return stopped("hostOriginal");
    retained = memberships[0].user;
  }
  const [closer] = await read.documents([assignedCloserId], id => ctx.db.get("users", id));
  if (read.state.capped) return stopped("limit");
  if (closer?.tenantId !== tenantId || !closer.isActive || closer.deletedAt !== undefined ||
      closer.invitationStatus === "pending") return stopped("host");
  const host = retained ?? closer.calendlyUserUri;
  if (!canonicalMember(host)) return stopped("host");
  if ((closer.calendlyUserUri !== undefined && closer.calendlyUserUri !== host) ||
      (deal.hostCalendlyUserUri !== undefined && deal.hostCalendlyUserUri !== host)) return stopped("hostConflict");

  const owners = await read.rows(firstTwo(ctx.db.query("users").withIndex("by_tenantId_and_calendlyUserUri",
    q => q.eq("tenantId", tenantId).eq("calendlyUserUri", host))), 2);
  const members = await read.rows(firstTwo(ctx.db.query("calendlyOrgMembers").withIndex("by_tenantId_and_calendlyUserUri",
    q => q.eq("tenantId", tenantId).eq("calendlyUserUri", host))), 2);
  const matches = await read.rows(firstTwo(ctx.db.query("calendlyOrgMembers").withIndex("by_tenantId_and_matchedUserId",
    q => q.eq("tenantId", tenantId).eq("matchedUserId", assignedCloserId))), 2);
  if (read.state.capped) return stopped("limit");
  if (owners.length > 1 || members.length > 1 || matches.length > 1) return stopped("hostAmbiguous");
  const [owner] = owners, [member] = members, [match] = matches;
  if ((owner && owner._id !== assignedCloserId) ||
      (member?.matchedUserId !== undefined && member.matchedUserId !== assignedCloserId) ||
      (match && match._id !== member?._id)) return stopped("hostConflict");
  // A legacy payload with no membership field needs the full reciprocal link.
  if (!retained && (!owner || !member || !match)) return stopped("host");
  return {
    host,
    evidence: [
      retained ? "invitation" : "roster", closer._id, closer.isActive, closer.invitationStatus ?? null,
      closer.calendlyUserUri ?? null, owner?._id ?? null, member?._id ?? null, member?.matchedUserId ?? null,
      match?._id ?? null, match?.calendlyUserUri ?? null,
    ],
  };
}

async function originalInvitation(
  ctx: QueryCtx, read: Reads, call: Meeting, deal: Deal, email: string, bookedAt: number,
) {
  const { tenantId, calendlyEventUri: event, calendlyInviteeUri: invitee } = call;
  if (call.bookingProvider === "calvana" || call.calvanaBookingId || call.rescheduledFromMeetingId ||
      call.reassignedFromCloserId || !event || !invitee || !sameInvitationUris(event, invitee) ||
      deal.calendlyEventUri !== event || deal.assignedCloserId !== call.assignedCloserId) return stopped("record");
  const byEvent = await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_calendlyEventUri", q =>
    q.eq("tenantId", tenantId).eq("calendlyEventUri", event)), 1);
  const byInvitee = await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_calendlyInviteeUri", q =>
    q.eq("tenantId", tenantId).eq("calendlyInviteeUri", invitee)), 1);
  if (read.state.capped) return stopped("limit");
  if (byEvent[0]?._id !== call._id || byInvitee[0]?._id !== call._id ||
      await ctx.db.query("meetings").withIndex("by_rescheduledFromMeetingId", q =>
        q.eq("rescheduledFromMeetingId", call._id)).first()) return stopped("record");
  if (await ctx.db.query("calendlyBookingFacts").withIndex("by_tenantId_and_eventUri_and_inviteeUri", q =>
      q.eq("tenantId", tenantId).eq("eventUri", event)).first()) return stopped("fact");
  const retained = await checkRetained(ctx, read, call, deal, bookedAt, "status");
  if ("reason" in retained) return retained;
  const { receipt, raw, original } = retained;
  if (typeof original.email !== "string" || normalizeEmail(original.email) !== email) return stopped("invitation");
  if (!await otherCallsAgree(ctx, read, call, deal.leadId, receipt.occurredAt))
    return stopped(read.state.capped ? "limit" : "related");
  const pending = await pendingReplacement(ctx, tenantId, event, invitee, { budget: read.state, byteBudget: limit });
  if (pending) return stopped(pending);

  // A just-arrived replacement may already be processed (even ignored) by
  // the time of the second read. Invalidate on any new invitation in flight.
  const [latest] = await read.documents([tenantId], id => ctx.db.query("rawWebhookEvents")
    .withIndex("by_tenantId_and_eventType", q => q.eq("tenantId", id).eq("eventType", "invitee.created"))
    .order("desc").first());
  if (read.state.capped) return stopped("limit");
  if (!latest) return stopped("latest");
  const source = await observationHost(ctx, read, call, deal, original);
  if ("reason" in source) return source;
  return {
    event, invitee, host: source.host, emailHash: await sha256Hex(email), scheduledAt: call.scheduledAt,
    endAt: call.scheduledAt + call.durationMinutes * 60_000, recordedAt: call._creationTime,
    evidence: [receipt, await sha256Hex(raw.payload), latest._id, source.evidence],
  };
}

// Called before and after Calendly. All identifiers supplied by the browser
// must match a pair selected independently from this admin's tenant.
const selection = { ...sameTimePair, recheck: v.optional(v.literal(true)) };
async function selectPair(ctx: QueryCtx, expected: ObjectType<typeof selection>) {
  const current = expected.recheck ? await availableScope(ctx) : await scope(ctx);
  if (!current) return null;
  const { actor, conn, setup, version, cutover } = current;
  const { tenantId, workspaceId } = actor;
  const { id } = expected;
  if (!/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  const read = invitationReads();
  const [object, duplicate] = await ctx.db.query("calvanaObjects").withIndex("by_tenantId_and_subjectId", q =>
    q.eq("tenantId", tenantId).eq("subjectId", id)).take(2);
  if (duplicate || !object?.meetingId || object.workspaceId !== workspaceId || object.deleted || object.linkedReview ||
      object.baselineAt !== undefined || object.applied !== object.observed || !currentSlot(object)) return null;
  const [meeting] = await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId", q =>
    q.eq("tenantId", tenantId).eq("calvanaBookingId", id)), 1);
  if (!meeting || meeting._id !== object.meetingId || meeting._id !== expected.meetingId ||
      meeting.bookingProvider !== "calvana" || meeting.scheduledAt !== expected.at || meeting.status !== "scheduled" ||
      meeting.canceledAt || meeting.rescheduledFromMeetingId || !meeting.calvanaProspectId ||
      object.prospectId !== meeting.calvanaProspectId) return null;
  // A non-unique sibling or submission in the shared history lookup must
  // not identify records before the browser's pair has been authenticated.
  const prospect = await prospectHistory(ctx, tenantId, meeting.calvanaProspectId, object, meeting.calvanaSubmissionId)
    .catch(() => null);
  if (!prospect || prospect.restricted) return null;
  const history = await read.rows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", q => q.eq("tenantId", tenantId).eq("subjectId", id)), 50);
  const creations = history.filter(r => r.type === "booking.created");
  const original = creations[0];
  if (read.state.capped) return null;
  const inconsistent = creations.length !== 1 || original.state !== "applied" || original.meetingId !== meeting._id ||
      original.baseline || original.protectedDelivery || original.fromLog === undefined ||
      original.proposal || original.importReview || original.reviewedBy ||
      !Number.isFinite(original.occurredAt) || original.occurredAt !== meeting.createdAt || history.at(-1)?.revision !== object.applied ||
      history.some(r => r.workspaceId !== workspaceId || r.state === "pending" || r.state === "held");
  // A reviewed historical import can retain its original signed creation.
  const tenant = !inconsistent && await ctx.db.get("tenants", tenantId);
  const live = tenant && original.occurredAt >= cutover && original.occurredAt >= conn.connectedAt &&
    await issuedWhileSelected(ctx, tenant, "calvana", original.occurredAt);
  let commands: Doc<"bookingCommands">[] = [];
  if (live) {
    const lock = await sha256Hex(tenantId + ":" + id);
    commands = await read.rows(ctx.db.query("bookingCommands").withIndex("by_tenantId_and_lock_and_createdAt", q =>
      q.eq("tenantId", tenantId).eq("lock", lock)), 50);
    if (read.state.capped) return null;
  }

  // Even when the Calvana history is incomplete, only disclose the reason
  // after the same bounded slot lookup confirms both calls and their owner.
  const at = meeting.scheduledAt;
  const slots = await read.rows(ctx.db.query("meetings").withIndex("by_tenantId_and_status_and_scheduledAt", q =>
    q.eq("tenantId", tenantId).eq("status", "scheduled").eq("scheduledAt", at)), 64);
  const ids = [...new Set(slots.map(m => m.opportunityId))];
  const deals = await read.documents(ids, key => ctx.db.get("opportunities", key));
  if (read.state.capped || deals.length !== ids.length || deals.some(d => d.tenantId !== tenantId)) return null;
  const deal = deals.find(d => d._id === meeting.opportunityId);
  if (!deal || deal.leadId !== expected.leadId || object.leadId !== deal.leadId || positionOf(deal) !== "booked")
    return null;
  const samePerson = new Set(deals.filter(d => d.leadId === deal.leadId).map(d => d._id));
  const others = slots.filter(m => m._id !== meeting._id && samePerson.has(m.opportunityId));
  const earlier = others[0];
  if (others.length !== 1 || earlier._id !== expected.earlierId || earlier.opportunityId === deal._id ||
      earlier.canceledAt || !Number.isFinite(earlier.createdAt) ||
      earlier.bookingProvider === "calvana" || earlier.calvanaBookingId) return null;
  const prior = deals.find(d => d._id === earlier.opportunityId);
  const lead = await ctx.db.get("leads", deal.leadId);
  const email = lead?.email && normalizeEmail(lead.email);
  if (!prior || positionOf(prior) !== "booked" || !lead || lead.tenantId !== tenantId ||
      lead.status === "merged" || lead.mergedIntoLeadId) return null;
  if (!live) return stopped("calvana");
  if (commands.some(r => r.state === "sending" || r.state === "uncertain" ||
      (r.state === "sent" && r.expectedRevision === object.applied))) return stopped("command");
  if (!email || isPlaceholderEmail(email)) return stopped("contact");
  const grant = await activeGrant(ctx, tenantId);
  if (!grant?.calendlyAccessToken || !grant.calendlyOrganizationUri ||
      !Number.isFinite(grant.calendlyTokenExpiresAt)) return stopped("grant");
  const checked = await originalInvitation(ctx, read, earlier, prior, email, original.occurredAt);
  if ("reason" in checked) return checked;
  const { evidence, ...fields } = checked;
  const invitation = { ...fields, organization: grant.calendlyOrganizationUri, bookedAt: original.occurredAt };
  const stamp = await sha256Hex(JSON.stringify([
    actor, version, cutover, conn._id, conn.connectedAt, conn.approvedAt, conn.approvedBy, setup,
    object._id, object.applied, history, commands,
    meeting, deal, lead, earlier, prior, invitation, evidence, grant._id, grant.calendlyUserUri,
    grant.calendlyAccessToken, grant.calendlyRefreshToken, grant.calendlyTokenExpiresAt, grant.lastTokenRefreshAt,
  ]));
  return { stamp, invitation, token: grant.calendlyAccessToken };
}

type Selection = NonNullable<Awaited<ReturnType<typeof selectPair>>>;
export type InvitationRead = Extract<Selection, { stamp: string }>;
export type SelectionIssue = Extract<Selection, { reason: string }>["reason"] | "selection";
export const source = internalQuery({ args: selection, handler: selectPair });
