import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalQuery, type QueryCtx } from "../_generated/server";
import { requireBookingAdmin } from "../lib/bookingProvider";
import { readLiveQueryRows, type LiveReadState } from "../lib/liveQueryBounds";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import type { CalvanaBooking } from "./events";

// These values travel only between the scoped comparison, the provider
// action and the commit. The dialog receives just the verified cancel time.
export const legacyInvitation = v.object({
  tenantId: v.id("tenants"), userId: v.id("users"), connectionId: v.id("tenantCalendlyConnections"),
  organization: v.string(), owner: v.string(), host: v.string(), memberId: v.id("calendlyOrgMembers"),
  meetingId: v.id("meetings"), event: v.string(), invitee: v.string(), emailHash: v.string(),
  recordedAt: v.number(), scheduledAt: v.number(), endAt: v.number(), canceledAt: v.number(),
});
export type LegacyInvitation = Infer<typeof legacyInvitation>;
export const legacyProof = v.object({
  binding: v.string(), eventCreatedAt: v.number(), inviteeCreatedAt: v.number(),
  providerCanceledAt: v.number(), eventCanceledAt: v.optional(v.number()),
});
export type LegacyProof = Infer<typeof legacyProof>;

// These are expectations about what the admin is looking at. Only a
// server-side query can select the earlier provider invitation.
export const sameTimePair = {
  id: v.string(), meetingId: v.id("meetings"), earlierId: v.id("meetings"), leadId: v.id("leads"), at: v.number(),
};

const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
// Calendly also issued opaque 16-character identifiers on older accounts.
const segment = "(?:" + uuid + "|[A-Za-z0-9]{16})";
const origin = "^https://api\\.calendly\\.com/";
const memberUri = new RegExp(origin + "users/" + segment + "$");
const orgUri = new RegExp(origin + "organizations/" + segment + "$");
const eventUri = new RegExp(origin + "scheduled_events/" + segment + "$");
const inviteeSuffix = new RegExp("^/invitees/" + segment + "$");

export function canonicalMember(uri: unknown): uri is string {
  return typeof uri === "string" && memberUri.test(uri);
}

export function sameInvitationUris(event: string, invitee: string) {
  return eventUri.test(event) && invitee.startsWith(event) && inviteeSuffix.test(invitee.slice(event.length));
}

export function canonicalInvitee(uri: unknown) {
  return typeof uri === "string" && sameInvitationUris(uri.split("/invitees/")[0], uri);
}

export const grantIssue = "Magnus couldn’t verify the earlier Calendly connection. Check its access in Booking.";
export const legacyIssue = "Magnus couldn’t verify the earlier Calendly cancellation. Check the original invitation.";
const collision = "Another Calendly record may refer to the earlier call. Check the invitation and its history.";
const incomplete = "Magnus couldn’t check the full Calendly history for this earlier call. Review it before importing.";

export const lookupTimeout = 12_000;

export async function activeGrant(ctx: QueryCtx, tenantId: Id<"tenants">) {
  const grants = await ctx.db.query("tenantCalendlyConnections")
    .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId)).take(2);
  const grant = grants[0];
  if (grants.length !== 1 || (grant.connectionStatus && grant.connectionStatus !== "connected") ||
      !grant.calendlyAccessToken || !grant.calendlyRefreshToken || !grant.calendlyTokenExpiresAt ||
      grant.calendlyTokenExpiresAt <= Date.now() + lookupTimeout || !orgUri.test(grant.calendlyOrganizationUri ?? "") ||
      !memberUri.test(grant.calendlyUserUri ?? "")) return;
  return grant;
}

async function binding(grant: Doc<"tenantCalendlyConnections">, invitation: LegacyInvitation) {
  // Convex serializes objects by field name. Make the order explicit across
  // runtimes and include the grant version in the review.
  return sha256Hex(JSON.stringify([
    Object.entries(invitation).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1),
    grant.calendlyAccessToken, grant.calendlyRefreshToken, grant.calendlyTokenExpiresAt, grant.lastTokenRefreshAt,
  ]));
}

// Only the server-side reader may use the current credential. Leave token
// renewal to the regular refresh job, even when a review is in progress.
export const checkedGrant = internalQuery({
  args: { invitation: legacyInvitation },
  handler: async (ctx, { invitation }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    if (tenant._id !== invitation.tenantId || userId !== invitation.userId || tenant.status !== "active") return null;
    const grant = await activeGrant(ctx, tenant._id);
    if (!grant || grant._id !== invitation.connectionId || grant.calendlyOrganizationUri !== invitation.organization ||
        grant.calendlyUserUri !== invitation.owner || !grant.calendlyAccessToken) return null;
    return { token: grant.calendlyAccessToken, binding: await binding(grant, invitation) };
  },
});

// Require positive evidence that this cancellation predates the tenant's
// stored facts. Never use a provider lookup to break a tie or repair a fact.
async function noPriorRecord(ctx: QueryCtx, call: Doc<"meetings">, event: string, invitee: string) {
  const { tenantId } = call;
  const [byEvent, byInvitee, delivery, recipient, recording] = await Promise.all([
    ctx.db.query("meetings").withIndex("by_tenantId_and_calendlyEventUri", (q) =>
      q.eq("tenantId", tenantId).eq("calendlyEventUri", event)).take(2),
    ctx.db.query("meetings").withIndex("by_tenantId_and_calendlyInviteeUri", (q) =>
      q.eq("tenantId", tenantId).eq("calendlyInviteeUri", invitee)).take(2),
    ctx.db.query("webhookDeliveries").withIndex("by_tenantId_and_eventUri", (q) =>
      q.eq("tenantId", tenantId).eq("eventUri", event)).first(),
    ctx.db.query("webhookDeliveries").withIndex("by_tenantId_and_inviteeUri_and_status", (q) =>
      q.eq("tenantId", tenantId).eq("inviteeUri", invitee)).first(),
    ctx.db.query("callRecordings").withIndex("by_meetingId", (q) => q.eq("meetingId", call._id)).first(),
  ]);
  if (delivery || recipient || recording || [byEvent, byInvitee].some((rows) =>
    rows.length !== 1 || rows[0]._id !== call._id)) return collision;
  // Before compact receipts, this index held either the invitation URI
  // or (when that was unavailable) the scheduled event URI. The character
  // after "/" is "0", so this includes the event itself and all its children.
  for (const eventType of ["invitee.created", "invitee.canceled", "invitee_no_show.created", "invitee_no_show.deleted"]) {
    if (await ctx.db.query("rawWebhookEvents")
      .withIndex("by_tenantId_and_eventType_and_calendlyEventUri", (q) =>
        q.eq("tenantId", tenantId).eq("eventType", eventType)
          .gte("calendlyEventUri", event).lt("calendlyEventUri", event + "0")).first()) return collision;
  }
  const facts = await readLiveQueryRows(ctx.db.query("calendlyBookingFacts")
    .withIndex("by_tenantId_and_eventUri_and_inviteeUri", (q) => q.eq("tenantId", tenantId)),
    2048, undefined, 1280 * 1024);
  if (facts.capped) return incomplete;
  if (!facts.rows.length || facts.rows.some((f) =>
    f._creationTime <= Math.max(call._creationTime, call.canceledAt!))) return legacyIssue;
  if (facts.rows.some((f) => f.eventUri === event || f.inviteeUri === invitee)) return collision;

  const pending = await pendingReplacement(ctx, tenantId, event, invitee);
  if (pending) return pending === "pendingConflict" ? collision : incomplete;
}

export async function pendingReplacement(
  ctx: QueryCtx, tenantId: Id<"tenants">, event: string, invitee: string,
  statusRead?: { budget: LiveReadState; byteBudget: number },
): Promise<"pendingLimit" | "pendingIncomplete" | "pendingConflict" | undefined> {
  // A replacement names this invitation in old_invitee, not in either
  // indexed URI. Read from both sides. A create without its receipt or
  // a pending receipt without a body leaves the history incomplete.
  const bodies = await readLiveQueryRows(ctx.db.query("rawWebhookEvents")
    .withIndex("by_tenantId_and_processed_and_eventType", (q) =>
      q.eq("tenantId", tenantId).eq("processed", false).eq("eventType", "invitee.created")),
    48, statusRead?.budget, statusRead?.byteBudget);
  if (bodies.capped) return "pendingLimit";
  const remaining = new Map(bodies.rows.map((row) => [row._id, row]));
  for (const status of ["queued", "blocked", "failed"] as const) {
    const pending = await readLiveQueryRows(ctx.db.query("webhookDeliveries")
      .withIndex("by_tenantId_and_status_and_receivedAt", (q) => q.eq("tenantId", tenantId).eq("status", status)),
      48, statusRead?.budget, statusRead?.byteBudget);
    if (pending.capped) return "pendingLimit";
    for (const receipt of pending.rows) {
      if (receipt.eventType !== "invitee.created") continue;
      const row = remaining.get(receipt.rawEventId);
      if (!row || row.calendlyEventUri !== receipt.inviteeUri) return "pendingIncomplete";
      remaining.delete(row._id);
      let raw: unknown;
      try { raw = JSON.parse(row.payload); } catch { return "pendingIncomplete"; }
      if (!isRecord(raw) || !isRecord(raw.payload) || raw.event !== "invitee.created") return "pendingIncomplete";
      const { old_invitee: previous, uri, scheduled_event: scheduled, event: parent } = raw.payload;
      if (previous === invitee || uri === invitee || parent === event ||
          (isRecord(scheduled) && scheduled.uri === event)) return "pendingConflict";
      if (uri !== receipt.inviteeUri || !isRecord(scheduled) || scheduled.uri !== receipt.eventUri ||
          typeof scheduled.uri !== "string" || (parent !== undefined && parent !== scheduled.uri) ||
          (previous !== null && (typeof previous !== "string" || (statusRead && !canonicalInvitee(previous)))))
        return "pendingIncomplete";
    }
  }
  if (remaining.size) return "pendingIncomplete";
}

export async function invitationHost(ctx: QueryCtx, deal: Doc<"opportunities">, call: Doc<"meetings">) {
  const { tenantId } = call;
  const closer = await ctx.db.get("users", call.assignedCloserId);
  const host = closer?.calendlyUserUri;
  if (closer?.tenantId !== tenantId || !closer.isActive || closer.deletedAt || closer.invitationStatus === "pending" ||
      !host || !memberUri.test(host) || (deal.hostCalendlyUserUri !== undefined && deal.hostCalendlyUserUri !== host))
    return;
  const [users, members, matches] = await Promise.all([
    ctx.db.query("users").withIndex("by_tenantId_and_calendlyUserUri", (q) =>
      q.eq("tenantId", tenantId).eq("calendlyUserUri", host)).take(2),
    ctx.db.query("calendlyOrgMembers").withIndex("by_tenantId_and_calendlyUserUri", (q) =>
      q.eq("tenantId", tenantId).eq("calendlyUserUri", host)).take(2),
    ctx.db.query("calendlyOrgMembers").withIndex("by_tenantId_and_matchedUserId", (q) =>
      q.eq("tenantId", tenantId).eq("matchedUserId", closer._id)).take(2),
  ]);
  if (users.length !== 1 || users[0]._id !== closer._id || members.length !== 1 ||
      matches.length !== 1 || matches[0]._id !== members[0]._id) return;
  return { host, memberId: members[0]._id };
}

export async function verifyLegacyLoss(
  ctx: QueryCtx, userId: Id<"users">, b: CalvanaBooking, lead: Doc<"leads">, deal: Doc<"opportunities">,
  call: Doc<"meetings">, evidence?: LegacyProof,
) {
  const { tenantId, calendlyEventUri: event, calendlyInviteeUri: invitee, scheduledAt, canceledAt } = call;
  const email = lead.email && normalizeEmail(lead.email);
  const phone = lead.phone && normalizePhone(lead.phone);
  if (deal.calendlyEventUri !== event || !event || !invitee || !sameInvitationUris(event, invitee) ||
      !canceledAt || canceledAt >= scheduledAt || deal.lostAt !== canceledAt || call._creationTime >= canceledAt ||
      call.fathomLink || call.noShowMarkedAt || call.reassignedFromCloserId ||
      !email || isPlaceholderEmail(email) || !phone || !b.prospect?.email || !b.prospect.phone ||
      normalizeEmail(b.prospect.email) !== email || normalizePhone(b.prospect.phone) !== phone)
    return legacyIssue;
  const grant = await activeGrant(ctx, tenantId);
  if (!grant) return grantIssue;
  const membership = await invitationHost(ctx, deal, call);
  if (!membership) return "Check the earlier closer’s Calendly account and team membership before importing.";
  const localIssue = await noPriorRecord(ctx, call, event, invitee);
  if (localIssue) return localIssue;
  const invitation: LegacyInvitation = {
    tenantId, userId, connectionId: grant._id, organization: grant.calendlyOrganizationUri!,
    owner: grant.calendlyUserUri!, ...membership, meetingId: call._id,
    event, invitee, emailHash: await sha256Hex(email), recordedAt: call._creationTime, scheduledAt,
    endAt: scheduledAt + call.durationMinutes * 60_000, canceledAt,
  };
  if (!evidence) return { invitation };
  if (evidence.binding !== await binding(grant, invitation) ||
      !Number.isFinite(evidence.providerCanceledAt) || evidence.providerCanceledAt > canceledAt ||
      Math.max(evidence.eventCreatedAt, evidence.inviteeCreatedAt) >
        Math.min(evidence.providerCanceledAt, invitation.recordedAt))
    return legacyIssue;
  return { evidence };
}
