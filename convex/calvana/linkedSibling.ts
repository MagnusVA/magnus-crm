import { ConvexError, v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { inspectBookingIdentity } from "../leads/identityResolution";
import { currentSlot } from "../lib/bookingSlots";
import { createLiveReadState, readLiveQueryRows } from "../lib/liveQueryBounds";
import { computeLatestActivityAt } from "../lib/opportunityActivity";
import { sha256Hex } from "../lib/secretBox";
import { request } from "./api";
import { retention, validCursor } from "./bookingHistory";
import { bookingInputs, evidence, safeTags } from "./bookings";
import { bookingFields, canonical } from "./cancellation";
import { parseCalvanaBooking } from "./events";
import { objectState } from "./inbox";
import { linkedLog, linkedPage, linkedReadIssue, readLinkedHistory, savedSlot, type LinkedState } from "./linkedHistory";
import { sameSlot } from "./sync";
import type { scope } from "./upcoming";

type Scope = Awaited<ReturnType<typeof scope>>;
type Meeting = Doc<"meetings">;
type Credit = Doc<"dealAttributions">;
const digest = (value: unknown) => sha256Hex(canonical(value));

const checkOther = "Check the other call’s scheduled time, Calvana link and outstanding changes.";
const checkHistory = "Verify the other call’s full booking history within Calvana’s 30-day event window.";
const checkPerson = "Check the person, form answers and submission for the other call.";
const checkCredit = "Verify the original credit on both calls before canceling either one.";
const changed = "The other call changed during this check. Check both invitations again.";
export const expiredReview = "The check of both invitations expired. Check the booking again.";
export const siblingProof = v.union(
  v.object({ issue: v.string() }),
  v.object({ raw: v.string(), log: linkedLog, expiresAt: v.number() }),
);
export type SiblingProof = Infer<typeof siblingProof>;
type SiblingSource = { id: string; stamp: string } | string | undefined;

// Derive the other invitation from the deal only after checking caller
// scope. No booking ID or choice of sibling comes from the client.
async function localSibling(ctx: QueryCtx, state: LinkedState, m: Meeting) {
  const { obj, deal, lead, meeting } = state;
  const { tenantId, workspaceId } = obj;
  const id = m.calvanaBookingId;
  if (!id || !/^bkg_[A-Za-z0-9_-]{1,128}$/.test(id) || id === obj.subjectId ||
      m.tenantId !== tenantId || m.bookingProvider !== "calvana" || m.opportunityId !== deal._id ||
      m._id === meeting._id || m.rescheduledFromMeetingId || m.scheduledAt <= meeting.scheduledAt ||
      m.scheduledAt <= Date.now() || m.status !== "scheduled" || m.canceledAt || m.heldMarkedAt ||
      m.noShowMarkedAt || m.reassignedFromCloserId || m.callProgram || m.soldProgramId ||
      m.calvanaCancellationLoss || m.fathomLink || !m.calvanaProspectId || m.utmTruncated) return checkOther;
  const same = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaBookingId", (q) =>
    q.eq("tenantId", tenantId).eq("calvanaBookingId", id)).take(2);
  if (same.length !== 1 || same[0]._id !== m._id || await ctx.db.query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", m._id)).first()) return checkOther;
  const tracking = await objectState(ctx, tenantId, id);
  if (!tracking || tracking.workspaceId !== workspaceId || tracking.meetingId !== m._id ||
      tracking.leadId !== lead._id || tracking.prospectId !== m.calvanaProspectId ||
      tracking.formId !== m.calvanaFormId || !currentSlot(tracking) || tracking.applied !== tracking.observed ||
      tracking.applied < 0 || tracking.deleted || tracking.cancellationReviewId || tracking.linkedReview ||
      tracking.baselineAt !== undefined || tracking.reviewedThrough !== undefined || tracking.canceledBeforeImport ||
      tracking.campaignReview || tracking.reviewedSourceDigest) return checkOther;
  const room = createLiveReadState(ctx);
  const receipts = await readLiveQueryRows(ctx.db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_subjectId_and_revision", (q) =>
      q.eq("tenantId", tenantId).eq("subjectId", id)), 12, room);
  if (receipts.capped || !receipts.rows.length || receipts.rows.some((r) =>
    r.workspaceId !== workspaceId || r.state !== "applied" || r.meetingId !== m._id || r.baseline || r.body ||
    r.proposal || r.coveredBy || r.waitingFor || r.protectedDelivery || r.reviewedBy || r.reviewedAt ||
    r.fromLog === undefined)) return checkOther;

  const commands = await readLiveQueryRows(ctx.db.query("bookingCommands")
    .withIndex("by_tenantId_and_providerBookingId", (q) =>
      q.eq("tenantId", tenantId).eq("providerBookingId", id)), 50, room);
  const outstanding = "Resolve outstanding scheduling requests for these calls before applying the cancellation.";
  if (commands.capped || commands.rows.some((c) => c.state !== "failed")) return outstanding;
  const lock = "single-use:" + deal._id;
  for (const status of ["sending", "uncertain"] as const) {
    const active = await readLiveQueryRows(ctx.db.query("bookingCommands")
      .withIndex("by_tenantId_and_state", (q) => q.eq("tenantId", tenantId).eq("state", status)), 50, room);
    if (active.capped || active.rows.some((c) => c.lock === lock || c.opportunityId === deal._id ||
        c.meetingId === m._id || c.meetingId === meeting._id || c.providerBookingId === id ||
        c.providerBookingId === obj.subjectId || (!c.providerBookingId && !c.opportunityId && !c.meetingId)))
      return outstanding;
  }
  const answers = await readLiveQueryRows(ctx.db.query("meetingFormResponses")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", m._id)), 50, room);
  if (answers.capped || answers.rows.some((a) => a.tenantId !== tenantId || a.opportunityId !== deal._id ||
    a.leadId !== lead._id)) return checkPerson;
  const stamp = await digest([m, tracking, receipts.rows, answers.rows, commands.rows]);
  return { stamp, id, meeting: m, tracking, rows: receipts.rows, answers: answers.rows };
}

export async function siblingSource(ctx: QueryCtx, state?: LinkedState): Promise<SiblingSource> {
  if (!state || state.capped || !state.rows.some((r) => r.type === "booking.cancelled" &&
    (r.state === "pending" || r.state === "held"))) return;
  const calls = await ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt", (q) =>
    q.eq("opportunityId", state.deal._id)).take(3);
  if (calls.length !== 2 || calls[0]._id !== state.meeting._id) return;
  const other = await localSibling(ctx, state, calls[1]);
  return typeof other === "string" ? other : { id: other.id, stamp: other.stamp };
}

// The histories have independent page, byte and event limits and share
// one deadline. Recheck the other invitation and its cursor immediately
// after the primary tail. Calvana offers no cross-booking read lock.
export async function readLinkedReview(
  ctx: ActionCtx, conn: Scope["conn"], id: string, stamp: string, current: () => Promise<unknown>,
  review: boolean | undefined, other: SiblingSource, started = Date.now(), reviewContactAnswers = false,
): Promise<{ log: typeof linkedLog.type; raw?: string; sibling?: SiblingProof; contactExpiresAt?: number }> {
  const expiresAt = started + 60_000;
  const paired = other && typeof other !== "string" ? other : undefined;
  const getOther = (booking: string) => request(ctx, conn, "/bookings/" + encodeURIComponent(booking),
    { history: true, maxResponseBytes: 768 * 1024 });
  const before = paired && await readLinkedHistory(ctx, conn, paired.id, paired.stamp,
    () => getOther(paired.id), true, expiresAt);
  const checkContact = !!review && !other && reviewContactAnswers;
  const primary = await readLinkedHistory(ctx, conn, id, stamp, current, review,
    paired || checkContact ? expiresAt : undefined, checkContact);
  if (primary.log.contactForm) return { ...primary, contactExpiresAt: expiresAt };
  const decline = (issue: string) => ({ ...primary, sibling: { issue } });
  if (typeof other === "string") return decline(other);
  if (!paired || !before || !primary.log.terminal) return primary;
  if (Date.now() >= expiresAt) return decline(expiredReview);
  if (!before.raw || !before.cursor || !before.log.terminal)
    return decline("Other call · " + before.log.endpoint);
  try {
    const latest = await getOther(paired.id);
    if (Date.now() >= expiresAt) return decline(expiredReview);
    const fields = bookingFields(latest);
    if (await digest(fields) !== before.log.terminal) return decline(changed);
    const tail = await linkedPage(ctx, conn, paired.id, before.cursor);
    if (!validCursor(tail.next_cursor) || tail.data.length || tail.has_more) return decline(changed);
    return { ...primary, sibling: { raw: JSON.stringify(fields), log: before.log, expiresAt } };
  } catch (error) {
    return decline("Other call · " + linkedReadIssue(error));
  }
}

// The original ledger records who received credit when each call was
// booked. Do not run the current campaign routing rules over old bookings.
export async function meetingCredit(ctx: QueryCtx, m: Meeting, all: Credit[]) {
  const { rows, capped } = await readLiveQueryRows(ctx.db.query("dealAttributions")
    .withIndex("by_tenantId_and_meetingId", (q) =>
      q.eq("tenantId", m.tenantId).eq("meetingId", m._id)), 32);
  const ids = (rows: Credit[]) => rows.map((r) => r._id).sort();
  if (capped || canonical(ids(rows)) !== canonical(ids(all.filter((r) => r.meetingId === m._id))) ||
      rows.some((r) => r.opportunityId !== m.opportunityId || r.meetingScheduledAt !== m.scheduledAt ||
        r.attributedAt !== m.createdAt) || new Set(rows.map((r) => r.role)).size !== rows.length) return false;
  const closer = rows.find((r) => r.role === "closer");
  const user = await ctx.db.get("users", m.assignedCloserId);
  if (user?.tenantId !== m.tenantId || !user.teamMemberId ||
      closer?.source.kind !== "booking_closer" || closer.source.userId !== user._id ||
      closer.teamMemberId !== user.teamMemberId || closer.teamId ||
      (await ctx.db.get("teamMembers", user.teamMemberId))?.tenantId !== m.tenantId) return false;
  if (m.attributionResolution === "none") return !m.utmParams && rows.length === 1;
  const team = rows.find((r) => r.role === "dm_team");
  const dm = rows.find((r) => r.role === "dm_closer");
  if (m.attributionResolution !== "mapped" || !m.utmParams?.utm_source || !m.utmParams.utm_medium || rows.length !== 3 ||
      team?.source.kind !== "booking_utm" || !team.teamId || team.teamMemberId || team.source.dmCloserId ||
      dm?.source.kind !== "booking_utm" || !dm.source.dmCloserId || !dm.teamMemberId || dm.teamId ||
      (await ctx.db.get("attributionTeams", team.teamId))?.tenantId !== m.tenantId ||
      (await ctx.db.get("teamMembers", dm.teamMemberId))?.tenantId !== m.tenantId) return false;
  const credited = await ctx.db.get("dmClosers", dm.source.dmCloserId);
  return credited?.tenantId === m.tenantId && credited.teamMemberId === dm.teamMemberId;
}

export async function verifiedSibling(
  ctx: QueryCtx, s: Scope, state: LinkedState, m: Meeting, proof: SiblingProof, credit: Credit[],
) {
  if ("issue" in proof) return proof.issue;
  if (Date.now() >= proof.expiresAt) return expiredReview;
  const other = await localSibling(ctx, state, m);
  if (typeof other === "string") return other;
  const { tracking, rows, id } = other;
  const { log, raw } = proof;
  if (log.stamp !== other.stamp) return changed;
  const { events, terminal } = log;
  const item = JSON.parse(raw);
  const b = parseCalvanaBooking(item);
  if (!events?.length || !terminal || terminal !== await digest(bookingFields(item)) ||
      b.id !== id || (item.workspace_id !== undefined && item.workspace_id !== s.conn.workspaceId) ||
      events.length !== rows.length || new Set(events.map((e) => e.id)).size !== rows.length ||
      events[0].type !== "booking.created" || events[0].occurredAt !== m.createdAt ||
      events.at(-1)!.revision !== tracking.applied || events.at(-1)!.type !== tracking.lastType ||
      events.at(-1)!.occurredAt !== tracking.lastEventAt) return checkHistory;
  const slot = await savedSlot(m);
  for (const [i, f] of events.entries()) {
    const r = rows[i];
    if (!f.review || f.at < Date.now() - retention || f.at > Date.now() || f.slot !== slot ||
        f.revision !== events[0].revision + i || f.revision !== r.revision || f.id !== r.eventId ||
        f.type !== r.type || f.occurredAt !== r.occurredAt ||
        (r.replayedDigest && r.replayedDigest !== f.review.delivery) ||
        (i && f.type !== "booking.updated" && f.type !== "booking.confirmed")) return checkHistory;
    if (f.review.issue) return "Other call · " + f.review.issue;
  }
  const expected = evidence(b, rows.at(-1)!.receivedAt);
  if (!sameSlot(m, b) || b.attendance !== "upcoming" || b.outcome || b.free !== false ||
      b.timezone !== m.calvanaTimeZone || m.calvanaConfirmed !== expected.calvanaConfirmed ||
      m.calvanaFree !== expected.calvanaFree || canonical(m.calvanaEvidence) !== canonical(expected.calvanaEvidence))
    return checkOther;
  if (canonical(safeTags(b)) !== canonical(m.utmParams) ||
      !await meetingCredit(ctx, state.meeting, credit) || !await meetingCredit(ctx, m, credit)) return checkCredit;
  const route = s.setup.forms.find((f) => f.formId === b.form?.id);
  const prospect = await objectState(ctx, m.tenantId, m.calvanaProspectId!);
  if ((b.form && !route) || (prospect && (prospect.workspaceId !== s.conn.workspaceId || prospect.spam ||
      prospect.deleted || prospect.observed !== prospect.applied ||
      (prospect.leadId && prospect.leadId !== state.lead._id)))) return checkPerson;
  try {
    const { submission, answers, identity } = await bookingInputs(ctx, s.conn, b, route);
    if (submission && (submission.deleted || submission.workspaceId !== s.conn.workspaceId ||
        submission.observed !== submission.applied || (submission.leadId && submission.leadId !== state.lead._id)))
      return checkPerson;
    const { match, conflicts, potentialDuplicateLeadId, withholdPhone } = await inspectBookingIdentity(ctx, identity);
    if (match?.lead._id !== state.lead._id || conflicts?.length || potentialDuplicateLeadId || withholdPhone)
      return checkPerson;
    const stored = other.answers.map((a) => canonical([a.questionLabelSnapshot, a.answerText])).sort();
    const expected = answers.map((a) => canonical([a.label.trim(), a.value.trim()])).sort();
    if (canonical(stored) !== canonical(expected)) return checkPerson;
    return { meeting: m, stamp: other.stamp, expiresAt: proof.expiresAt,
      consent: await digest([log, submission, prospect, identity, match.via, route]) };
  } catch (error) {
    if (error instanceof ConvexError) return checkPerson;
    throw error;
  }
}

export async function keptSibling(
  ctx: QueryCtx, state: LinkedState, updated: Doc<"opportunities">, sibling: { meeting: Meeting; stamp: string },
  credit: Credit[],
) {
  const calls = await ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt", (q) =>
    q.eq("opportunityId", updated._id)).take(3);
  if (calls.length !== 2 || calls[0]._id !== state.meeting._id || calls[1]._id !== sibling.meeting._id) return false;
  const kept = await localSibling(ctx, state, calls[1]);
  if (typeof kept === "string" || kept.stamp !== sibling.stamp ||
      !await meetingCredit(ctx, calls[0], credit) || !await meetingCredit(ctx, calls[1], credit)) return false;
  const expected = { ...state.deal, nextMeetingId: kept.meeting._id, nextMeetingAt: kept.meeting.scheduledAt,
    latestMeetingId: kept.meeting._id, latestMeetingAt: kept.meeting.scheduledAt };
  return canonical(updated) === canonical({ ...expected, latestActivityAt: computeLatestActivityAt(expected) });
}
