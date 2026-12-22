import { ConvexError } from "convex/values";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { inspectBookingIdentity, isPlaceholderPollutedLead } from "../leads/identityResolution";
import { normalizeUtmValue } from "../lib/attribution/normalize";
import { currentSlot, hasPayment, hasPendingWork } from "../lib/bookingSlots";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { questionFieldKey } from "../lib/meetingFormResponses";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { sha256Hex } from "../lib/secretBox";
import { bookingInputs, evidence, safeTags } from "./bookings";
import { bookingFields, canonical } from "./cancellation";
import { createLock } from "./commands";
import type { CalvanaBooking } from "./events";
import { compareHeldImport, heldImportState } from "./heldImport";
import { objectState } from "./inbox";
import { materializedCreate } from "./linkedContact";
import type { LinkedLog } from "./linkedHistory";
import { verifiedMapping } from "./linkedReview";
import { meetingCredit } from "./linkedSibling";
import { qualifiedBooking, qualifiedReviewAvailable, type QualifiedConsent } from "./qualifiedImport";
import type { scope } from "./upcoming";

type Scope = Awaited<ReturnType<typeof scope>>;
type State = NonNullable<Awaited<ReturnType<typeof heldImportState>>>;
type Receipt = Doc<"calvanaReceipts">;
type Decision = NonNullable<Receipt["importReview"]>;
export type ImportPlan = Decision & { labels?: { calvana: string; magnus: string } };

// Consent is about a specific import proposal. The live booking's own
// receipts and cursor stay on their ordinary processing path.
export function importReadback(copy?: Receipt) {
  if (!copy?.importReview || !copy.reviewedBy || !copy.reviewedAt || !copy.coveredBy ||
      copy.type !== "booking.snapshot" || copy.revision !== -1 || !copy.baseline ||
      copy.state !== "ignored" || copy.proposal?.requiresOwner !== false || copy.meetingId) return;
  const { revision, through, qualified } = copy.importReview;
  return { revision, through, reviewedAt: copy.reviewedAt, ...(qualified && { qualified: {
    labelsDiffer: qualified.labelsDiffer, qualifiedAt: qualified.qualifiedAt, bookedAt: qualified.bookedAt,
  } }) };
}

export async function savedImport(ctx: QueryCtx, conn: Doc<"calvanaConnections">, id: string) {
  const copy = await ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_state_and_revision", q =>
      q.eq("tenantId", conn.tenantId).eq("subjectId", id).eq("state", "ignored").eq("revision", -1)).first();
  if (copy?.workspaceId === conn.workspaceId && importReadback(copy)) return copy;
}

async function openRequest(ctx: QueryCtx, state: State, email: string, qualifiedConnection?: Scope["conn"]) {
  const { obj, meeting, deal } = state;
  const { tenantId, subjectId } = obj;
  const calendarLock = await sha256Hex(tenantId + ":" + createLock(meeting.calvanaCalendarId!, email));
  const locks = ["single-use:" + deal._id, await sha256Hex(tenantId + ":" + subjectId), calendarLock];
  const budget = createLiveReadState(ctx);
  // A sent command can still be waiting for its event and booking ID.
  for (const lock of locks) {
    const commands = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_lock_and_createdAt", q => q.eq("tenantId", tenantId).eq("lock", lock)), 50, budget);
    if (commands.capped) return true;
    for (const command of commands.rows) {
      if (command.state === "failed") continue;
      if (!qualifiedConnection || lock !== calendarLock || command.providerBookingId === subjectId ||
          !await materializedCreate(ctx, qualifiedConnection, command, deal._id)) return true;
    }
  }
  for (const status of ["sending", "uncertain"] as const) {
    const commands = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_state", q => q.eq("tenantId", tenantId).eq("state", status)), 50, budget);
    if (commands.capped || commands.rows.some(c => c.operation === "create" ||
        c.opportunityId === deal._id || c.meetingId === meeting._id || c.providerBookingId === subjectId ||
        (!c.opportunityId && !c.meetingId && !c.providerBookingId))) return true;
  }
  return false;
}

async function originalCall(ctx: QueryCtx, s: Scope, state: State, b: CalvanaBooking, log: LinkedLog, qualified: boolean) {
  const { obj, rows, copy, meeting: m, deal, lead, creation } = state;
  if (!currentSlot(obj) || obj.transferThrough !== undefined || obj.transferAttempt ||
      copy.snapshotInvitation || copy._creationTime >= creation._creationTime ||
      obj.leadId !== lead._id || obj.spam || obj.recoveryAt || m.rescheduledFromMeetingId ||
      rows.some(r => r.transferAudit || r.importReview || r.transferCheck ||
        (r.replayedDigest && r.replayedDigest !== log.events?.find(e => e.revision === r.revision)?.review?.delivery)) ||
      b.bookedById !== null || !b.prospect?.email || !b.calendar || b.truncated || !b.confirmation?.confirmed ||
      !b.startAt || b.startAt <= Date.now() || b.bookedAt !== creation.occurredAt || m.createdAt !== b.bookedAt ||
      m.calvanaTimeZone !== b.timezone ||
      m.status !== "scheduled" || m.heldMarkedAt || m.canceledAt || m.noShowMarkedAt || m.reassignedFromCloserId ||
      m.callProgram || m.soldProgramId || m.calvanaCancellationLoss || lead.status === "merged" ||
      deal.firstMeetingId !== m._id || deal.stage !== "booked" || deal.outcome !== "open" ||
      deal.assignedCloserId !== m.assignedCloserId || deal.paymentReceivedAt || deal.soldProgramId ||
      deal.potentialDuplicateLeadId || s.conn.rosterPending?.calendarIds.includes(b.calendar.id)) return;
  const calls = await ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt", q =>
    q.eq("opportunityId", deal._id)).take(2);
  if (calls.length !== 1 || calls[0]._id !== m._id || await hasPayment(ctx, deal._id) ||
      await hasPendingWork(ctx, deal._id) || await openRequest(ctx, state, b.prospect.email, qualified ? s.conn : undefined)) return;
  return await verifiedMapping(ctx, s, m);
}

async function customer(ctx: QueryCtx, s: Scope, state: State, b: CalvanaBooking, qualified: boolean) {
  const { tenantId, workspaceId } = s.conn;
  const { lead } = state;
  const forms = s.setup.forms.filter(f => f.formId === b.form?.id);
  if (!b.prospect || (b.form && forms.length !== 1) || await isPlaceholderPollutedLead(ctx, lead._id)) return;
  const route = forms[0];
  const { identity, submission, answers } = await bookingInputs(ctx, s.conn, b, route);
  const prospect = await objectState(ctx, tenantId, b.prospect.id);
  for (const record of [submission, prospect]) {
    if (record && (record.workspaceId !== workspaceId || record.deleted || record.spam || record.recoveryAt ||
        record.applied !== record.observed || record.linkedConflict ||
        (record.leadId && record.leadId !== lead._id))) return;
  }
  const { match, conflicts, withholdPhone, potentialDuplicateLeadId } = await inspectBookingIdentity(ctx, identity);
  const instagram = identity.socialHandle && normalizeInstagramHandle(identity.socialHandle.rawValue);
  if (match?.lead._id !== lead._id || conflicts?.length || withholdPhone || potentialDuplicateLeadId ||
      !identity.email || isPlaceholderEmail(identity.email) || !lead.email || normalizeEmail(lead.email) !== identity.email ||
      (b.prospect.phone && (!identity.phone || !lead.phone || normalizePhone(lead.phone) !== identity.phone)) ||
      (identity.socialHandle && !instagram) || (!qualified && identity.fullName && identity.fullName.trim() !== lead.fullName)) return;
  const owners = [];
  for (const [type, value] of [["email", identity.email], ["phone", identity.phone], ["instagram", instagram]] as const) {
    if (!value) continue;
    const records = await ctx.db.query("leadIdentifiers").withIndex("by_tenantId_and_type_and_value", q =>
      q.eq("tenantId", tenantId).eq("type", type).eq("value", value)).take(2);
    if (records.length !== 1 || records[0].leadId !== lead._id) return;
    owners.push(records[0]);
  }
  const saved = await readLiveQueryRows(ctx.db.query("meetingFormResponses")
    .withIndex("by_meetingId", q => q.eq("meetingId", state.meeting._id)), 50);
  if (saved.capped || saved.rows.length !== answers.length) return;
  const occurrences = new Map<string, number>();
  for (const answer of answers) {
    const label = answer.label.trim();
    const occurrence = occurrences.get(label) ?? 0;
    const key = await questionFieldKey(label, occurrence);
    occurrences.set(label, occurrence + 1);
    const row = saved.rows.find(r => r.fieldKey === key);
    if (!row || row.tenantId !== tenantId || row.leadId !== lead._id || row.opportunityId !== state.deal._id ||
        row.capturedAt !== state.creation.receivedAt || row.questionLabelSnapshot !== label ||
        row.answerText !== answer.value.trim()) return;
  }
  return { owners, evidence: [lead, prospect, submission, owners, saved.rows] };
}

// Compare the saved recipients of booking credit, without reassigning
// a historical booking according to today's campaign routing rules.
async function attribution(ctx: QueryCtx, state: State, b: CalvanaBooking, raw: unknown, qualified: boolean) {
  const { meeting, deal } = state;
  const { tenantId } = meeting;
  const tags = safeTags(b);
  const params = bookingFields(raw).url_params;
  if (meeting.utmTruncated || canonical(tags) !== canonical(meeting.utmParams) ||
      canonical(tags) !== canonical(deal.utmParams) || canonical(tags ?? {}) !== canonical(params ?? {})) return;
  const credit = await readLiveQueryRows(ctx.db.query("dealAttributions")
    .withIndex("by_tenantId_and_opportunityId_and_role", q =>
      q.eq("tenantId", tenantId).eq("opportunityId", deal._id)), 32);
  if (credit.capped || credit.rows.some(r => r.meetingId !== meeting._id &&
        !(qualified && r.role === "setter" && !r.meetingId)) ||
      !await meetingCredit(ctx, meeting, credit.rows)) return;
  if (!tags) return qualified ? undefined : { rows: credit.rows, evidence: [credit.rows] };
  const creditedTeam = credit.rows.find(r => r.role === "dm_team")?.teamId;
  const source = credit.rows.find(r => r.role === "dm_closer")?.source;
  if (!b.form || !creditedTeam || source?.kind !== "booking_utm" || !source.dmCloserId) return;
  const team = await ctx.db.get("attributionTeams", creditedTeam);
  const dm = await ctx.db.get("dmClosers", source.dmCloserId);
  if (team?.tenantId !== tenantId || dm?.tenantId !== tenantId || dm.teamId !== team._id ||
      team.normalizedUtmSource !== normalizeUtmValue(tags.utm_source) ||
      dm.normalizedUtmMedium !== normalizeUtmValue(tags.utm_medium)) return;
  return { rows: credit.rows, evidence: [credit.rows, team, dm] };
}

export async function checkImport(
  ctx: QueryCtx, s: Scope, b: CalvanaBooking, raw: unknown, log: LinkedLog, offer: boolean, consent?: QualifiedConsent,
): Promise<{ check: Awaited<ReturnType<typeof compareHeldImport>>["check"]; plan?: Decision;
  labels?: ImportPlan["labels"]; copy?: Receipt; creation?: Receipt["_id"] }> {
  const state = await heldImportState(ctx, s.conn, b.id);
  const { check, match } = await compareHeldImport(s.conn, b, raw, log, state);
  if (!state || !offer || !match) return { check };
  const decline = (message: string) => ({ check: { ...check, message } });
  // The creation can come from either source. For the two later updates
  // require independent signed receipts as well as the fresh log. The
  // applied confirmation supplies the evidence clock on the live call.
  const [, video, confirmation] = state.rows.filter(r => !r.baseline);
  if (state.creation.fromLog === undefined || video.fromLog !== false || confirmation.fromLog !== false ||
      canonical(state.meeting.calvanaEvidence) !== canonical(evidence(b, confirmation.receivedAt).calvanaEvidence))
    return decline("Check the signed updates and the linked call’s confirmation evidence.");
  // Missing setter evidence on a qualified deal must never turn it into an ordinary proposal.
  const qualified = state.deal.source === "slack_qualified" || !!state.deal.qualifiedBy || state.deal.qualifiedAt !== undefined;
  const mapping = await originalCall(ctx, s, state, b, log, qualified);
  if (!mapping) return decline("Check the linked call, open deal, program, closer and pending requests.");
  if (qualified) {
    if (!qualifiedReviewAvailable(consent) || match.revision !== state.creation.revision)
      return decline("Check the original booking and its Slack qualification before resolving this proposal.");
  } else {
    // A qualification can survive a deal repair even when the setter and
    // source did not. A later Slack submission on a booked deal is not a qualification.
    const { tenantId, _id, leadId } = state.deal;
    const history = await readLiveQueryRows(ctx.db.query("slackQualificationEvents")
      .withIndex("by_tenantId_and_opportunityId", q => q.eq("tenantId", tenantId).eq("opportunityId", _id)), 32);
    if (history.capped || history.rows.some(r => r.resultKind !== "already_booked" || r.leadId !== leadId ||
        r.submittedAt < state.meeting.createdAt || r._creationTime < state.meeting._creationTime))
      return decline("Check the qualification history on this deal before resolving the proposal.");
  }
  const contactIssue = "Check the person, identifiers and saved form answers on the linked call.";
  let person;
  try {
    person = await customer(ctx, s, state, b, qualified);
  } catch (error) {
    if (!(error instanceof ConvexError)) throw error;
  }
  if (!person) return decline(contactIssue);
  const credit = await attribution(ctx, state, b, raw, qualified);
  if (!credit) return decline("Check the booking credit and tracking on the linked call.");
  const basis = [s.actor, s.version, state.stamp, match, log.events, log.terminal, mapping, person.evidence, credit.evidence];
  if (qualified && consent) {
    const verified = await qualifiedBooking(ctx, s.conn, state, b, raw, person.owners, credit.rows, consent);
    if (typeof verified === "string") return decline(verified);
    const key = await sha256Hex(canonical(["qualified-import", ...basis, verified]));
    check.message = "The live booking joined the earlier Slack deal. Review only the outstanding import proposal.";
    return { check, plan: { ...match, key, qualified: verified.qualified }, labels: verified.labels,
      copy: state.copy, creation: state.creation._id };
  }
  const key = await sha256Hex(canonical(["original-import", ...basis]));
  check.message = "The booking event already created this call. Review the earlier import proposal below.";
  return { check, plan: { ...match, key }, copy: state.copy, creation: state.creation._id };
}
