import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc } from "../_generated/dataModel";
import { env, type QueryCtx } from "../_generated/server";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { normalizeEmail, normalizePhone } from "../lib/normalization";
import { isRecord } from "../lib/payloadExtraction";
import { bookingFieldIssue } from "./bookingHistory";
import { bookingFields, canonical } from "./cancellation";
import type { CalvanaBooking } from "./events";
import type { heldImportState } from "./heldImport";
import { outstandingContactRequest } from "./linkedContact";
import { setterQualification } from "./reviewed";

type State = NonNullable<Awaited<ReturnType<typeof heldImportState>>>;
type Event = Doc<"domainEvents">;
type Credit = Doc<"dealAttributions">;
type Qualified = NonNullable<NonNullable<Doc<"calvanaReceipts">["importReview"]>["qualified"]>;
export type QualifiedConsent = Pick<Qualified, "version" | "expiresAt">;

export function qualifiedReviewAvailable(consent?: QualifiedConsent) {
  return consent?.version === "qualified-v1" && Number.isFinite(consent.expiresAt) &&
    consent.expiresAt > Date.now() && env.CALVANA_QUALIFIED_IMPORT_REVIEW_DISABLED !== "1";
}

function metadata(row: Event) {
  try {
    const data: unknown = row.metadata && JSON.parse(row.metadata);
    return isRecord(data) ? data : {};
  } catch {
    return {};
  }
}

// A later repair can move a meeting, answers and credit together. Check the
// original two transactions as well as the references that exist today.
async function originalLinks(ctx: QueryCtx, state: State, qualification: Doc<"slackQualificationEvents">, setter: Credit) {
  const { lead, deal, meeting, creation } = state;
  const { tenantId } = deal;
  const room = createLiveReadState();
  async function one(kind: Event["entityType"], id: string, at: number, type: string) {
    const result = await readLiveQueryRows(ctx.db.query("domainEvents")
      .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", q =>
        q.eq("tenantId", tenantId).eq("entityType", kind).eq("entityId", id).eq("occurredAt", at)), 32, room);
    const matches = result.rows.filter(r => r.eventType === type);
    const [event] = matches;
    if (!result.capped && matches.length === 1 && event.source === "pipeline" && event.leadId === lead._id)
      return event;
  }
  const touch = await one("lead", lead._id, qualification.submittedAt, "lead.slack_qualified");
  const opened = await one("opportunity", deal._id, deal.createdAt, "opportunity.created");
  // Backfilled touches can repeat the original occurredAt after a split.
  // The live qualification inserts the touch before opportunity.created.
  if (!touch || !opened || !setter.teamMemberId || touch.teamMemberId !== setter.teamMemberId ||
      opened.teamMemberId !== setter.teamMemberId || opened.toStatus !== "qualified" ||
      metadata(opened).source !== "slack_qualified" ||
      !(deal._creationTime < qualification._creationTime && qualification._creationTime < setter._creationTime &&
        setter._creationTime < touch._creationTime && touch._creationTime < opened._creationTime &&
        opened._creationTime < meeting.createdAt)) return;
  const evidence = metadata(touch);
  if (evidence.qualificationEventId !== qualification._id || evidence.opportunityId !== deal._id ||
      evidence.resultKind !== "created_opportunity") return;
  const booked = await one("meeting", meeting._id, meeting.createdAt, "meeting.created");
  const joined = await one("opportunity", deal._id, meeting.createdAt, "slack_qualified_lead_booked");
  if (!booked || !joined || booked.toStatus !== "scheduled" ||
      !(creation._creationTime < meeting._creationTime && meeting._creationTime < booked._creationTime &&
        booked._creationTime < joined._creationTime)) return;
  const call = metadata(booked);
  const link = metadata(joined);
  if (call.source !== "calvana" || call.opportunityId !== deal._id ||
      link.leadId !== lead._id || link.meetingId !== meeting._id) return;
  return [touch, opened, booked, joined];
}

async function originalSetter(ctx: QueryCtx, state: State, handle: string, credit: Credit[]) {
  const { deal, lead, meeting } = state;
  const { tenantId, qualifiedBy } = deal;
  if (deal.source !== "slack_qualified" || !qualifiedBy || deal.qualifiedAt !== qualifiedBy.submittedAt ||
      deal.createdAt >= meeting.createdAt || lead.firstSeenAt >= meeting.createdAt ||
      lead._creationTime >= meeting.createdAt) return;
  const result = await setterQualification(ctx, deal, handle, meeting.createdAt, credit);
  if (typeof result === "string") return;
  const { event } = result;
  const setter = credit.find(r => r.role === "setter")!;
  if (setter.meetingId || setter.teamId || !setter.teamMemberId || setter.meetingScheduledAt !== undefined ||
      setter.attributedAt !== event.submittedAt || event.createdAt !== deal.createdAt ||
      canonical(event.qualifiedBy) !== canonical(qualifiedBy)) return;
  const [user, duplicate] = await ctx.db.query("slackUsers").withIndex("by_tenantId_and_slackUserId", q =>
    q.eq("tenantId", tenantId).eq("slackUserId", event.slackUserId)).take(2);
  const setters = await ctx.db.query("slackUsers").withIndex("by_tenantId_and_teamMemberId", q =>
    q.eq("tenantId", tenantId).eq("teamMemberId", setter.teamMemberId)).take(2);
  const install = await ctx.db.get("slackInstallations", event.installationId);
  if (!user || duplicate || setters.length !== 1 || setters[0]._id !== user._id ||
      user.teamMemberId !== setter.teamMemberId || user.installationId !== event.installationId ||
      user.slackTeamId !== event.slackTeamId || install?.tenantId !== tenantId || install.teamId !== event.slackTeamId ||
      (await ctx.db.get("teamMembers", setter.teamMemberId))?.tenantId !== tenantId) return;
  // Do not bind Slack credentials, mutable profile text or a synchronized last-seen clock.
  return { event, events: result.events, setter, userId: user._id, installationId: install._id };
}

export async function qualifiedBooking(
  ctx: QueryCtx, conn: Doc<"calvanaConnections">, state: State, b: CalvanaBooking, raw: unknown,
  owners: Doc<"leadIdentifiers">[], credit: Credit[], consent: QualifiedConsent,
) {
  const { lead, meeting } = state;
  const route = conn.mappings?.forms.find(r => r.formId === b.form?.id);
  const question = route?.handleQuestion;
  const form = conn.catalog.forms.find(f => f.id === b.form?.id);
  const fields = bookingFields(raw);
  const calvana = b.prospect?.name || [b.prospect?.firstName, b.prospect?.lastName].filter(Boolean).join(" ");
  const magnus = lead.fullName;
  const handle = owners.find(r => r.type === "instagram");
  const phone = owners.find(r => r.type === "phone");
  if (!calvana.trim() || !magnus?.trim() || !b.prospect?.email || !b.submissionId ||
      b.submissionId !== meeting.calvanaSubmissionId || b.prospect.id !== meeting.calvanaProspectId ||
      state.obj.prospectId !== b.prospect.id || !b.form || state.obj.formId !== b.form.id || meeting.calvanaFormId !== b.form.id ||
      !question || form?.questions.filter(q => q.id === question && q.type === "text").length !== 1 ||
      bookingFieldIssue(fields, b, question) || !handle || !phone || owners.length !== 3 ||
      handle.source !== "slack_qualified" || handle.sourceMeetingId || handle.createdAt >= meeting.createdAt ||
      handle._creationTime >= meeting.createdAt || normalizeInstagramHandle(handle.rawValue) !== handle.value ||
      owners.some(r => r.source === "merge" || r.confidence !== "verified" ||
        (r.sourceMeetingId && r.sourceMeetingId !== meeting._id) ||
        (r.type === "email" && normalizeEmail(r.rawValue) !== r.value) ||
        (r.type === "phone" && normalizePhone(r.rawValue) !== r.value)))
    return "Verify the original Instagram answer, email and phone on this qualified booking.";
  const identifiers = await ctx.db.query("leadIdentifiers").withIndex("by_leadId", q => q.eq("leadId", lead._id)).take(4);
  if (identifiers.length !== owners.length || identifiers.some(r => !owners.some(owner => owner._id === r._id)) ||
      await ctx.db.query("leadMergeHistory").withIndex("by_sourceLeadId", q => q.eq("sourceLeadId", lead._id)).first() ||
      await ctx.db.query("leadMergeHistory").withIndex("by_targetLeadId", q => q.eq("targetLeadId", lead._id)).first())
    return "Check additional identifiers or merged contacts on the qualified deal.";
  const slack = await originalSetter(ctx, state, handle.value, credit);
  if (!slack) return "Verify the earlier Slack qualification and the original setter’s credit on this deal.";
  const links = await originalLinks(ctx, state, slack.event, slack.setter);
  if (!links) return "Check the original qualification and booking events that linked this call to the deal.";
  if (await outstandingContactRequest(ctx, conn, state, b.prospect.email, phone.value, { instagram: handle.value }))
    return "Check competing bookings and outstanding requests for this person.";
  return {
    labels: { calvana, magnus },
    qualified: { ...consent, labelsDiffer: calvana !== magnus, qualifiedAt: slack.event.submittedAt, bookedAt: meeting.createdAt },
    proof: [slack, links, form],
  };
}
