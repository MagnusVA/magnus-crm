import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { preserveQualificationAuditMatchForScheduledMeeting } from "../leadGen/auditMatching";
import { inspectBookingIdentity, resolveLeadIdentity, type ResolveLeadIdentityResult } from "../leads/identityResolution";
import { normalizeEmail, normalizePhone, isPlaceholderEmail } from "../lib/normalization";
import { earlierContactDispute } from "./contactOrder";
import { newDealStageFields } from "../opportunities/dealState";
import { systemLossReasonOf } from "../opportunities/stages";
import { followUpJoinTargets, positionOf } from "../pipeline/bookingTargets";
import { findOpenSlackQualifiedOpportunity, wasStaleExpiredAfter } from "../pipeline/slackJoinLookup";
import { recordInsertedBooking, syncLeadFromBooking } from "../pipeline/inviteeCreated";
import { emitDomainEvent } from "../lib/domainEvents";
import { recordBookingSettlement } from "../pipeline/bookingSettlements";
import { patchOpportunityLifecycle, transitionOpportunity } from "../lib/opportunityActivity";
import { callTypeForBooking } from "../lib/dealCallTypes";
import { issuedWhileSelected } from "../lib/bookingProvider";
import { hasPayment, hasPendingWork } from "../lib/bookingSlots";
import { extractUtmParams, type UtmParams } from "../lib/utmParams";
import {
  isInternalUtm,
  resolutionPatch,
  resolveAttributionForTenant,
} from "../lib/attribution/resolveAttribution";
import { insertOpportunityAggregate } from "../reporting/writeHooks";
import { approved, roster, routeIssue, supportedAssignment } from "./catalog";
import { rosterWindow, uncertainRoster } from "./rosterHistory";
import { matchesReturnProgram, returnForm } from "./links";
import { rosterAllowsOriginal, routeStillMatches } from "./routeHistory";
import { contactReviewRequired, prospectHistory } from "./objects";
import { teamAllowed } from "./trackedCredit";
import type { BookedProgram } from "../pipeline/bookedProgram";
import type { CalvanaBooking, CalvanaEvent } from "./events";
import type { Mappings } from "./schema";

type Connection = Doc<"calvanaConnections">;
type Meeting = Doc<"meetings">;
// These reviews cannot restore chronological order. Do not stall a later
// valid booking while an admin decides whether to import the old one.
export const OUTSIDE_BOOKING_WINDOW = "Booking from an earlier link or outside the active booking window.";
export const CHANGED_ROUTE = "The original Calvana route is uncertain or has changed. Review the current host and program before importing.";
export const LATE_BOOKING =
  "A later booking has already been recorded. Verify the earlier booking before attaching it without new credit.";
export function hold(reason: string): never {
  throw new ConvexError("Hold: " + reason);
}

export { latestProspectMeeting } from "./objects";

export async function mappedHost(ctx: QueryCtx, conn: Connection, memberId: string, previous?: Meeting) {
  const member = conn.catalog.members.find((m) => m.id === memberId);
  // Changing the time of an invitation is not a transfer of ownership.
  const userId = previous?.calvanaHostId === memberId
    ? previous.assignedCloserId
    : conn.mappings?.hosts.find((h) => h.memberId === memberId)?.userId;
  if (!member?.active || !member.takesCalls || !userId) hold("Link the Calvana host to a closer.");
  const user = await ctx.db.get("users", userId);
  if (
    user?.tenantId !== conn.tenantId ||
    user.role !== "closer" ||
    user.invitationStatus === "pending" ||
    !user.isActive ||
    user.deletedAt
  )
    hold("The mapped closer is inactive or has a pending invite.");
  return user;
}

export function safeTags(booking: CalvanaBooking) {
  const tags = extractUtmParams(booking.urlParams);
  if (!tags) return;
  for (const name of Object.keys(tags) as (keyof UtmParams)[]) {
    const value = tags[name];
    if (!value || value.length > 256 || /[\x00-\x1F@]|:\/\//.test(value)) delete tags[name];
  }
  return Object.keys(tags).length ? tags : undefined;
}

export async function credit(
  ctx: QueryCtx,
  conn: Connection,
  b: CalvanaBooking,
  tags: UtmParams | undefined,
  route: Mappings["forms"][number] | undefined,
  replacement: boolean,
) {
  const tenantId = conn.tenantId;
  const resolved = await resolveAttributionForTenant(ctx, { tenantId, utmParams: tags });
  if (!resolved.teamId || !route || !tags?.utm_source || replacement) {
    if (resolved.teamId)
      return { ...resolved, teamId: undefined, dmCloserId: undefined, resolutionStatus: "unmapped" as const };
    return resolved;
  }
  const team = await ctx.db.get("attributionTeams", resolved.teamId);
  const allowed = team?.tenantId === tenantId && teamAllowed(route, team);
  // Parameterless rebooks can inherit the previous set. A shared link used by
  // a different prospect is independent. Never count a move as an acquisition.
  const previous = b.prospect
    ? await ctx.db
        .query("meetings")
        .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
          q.eq("tenantId", tenantId).eq("calvanaProspectId", b.prospect!.id).lte("createdAt", b.bookedAt!),
        )
        .order("desc")
        .take(60)
    : [];
  const last = previous.find((m) => m.calvanaCalendarId === b.calendar?.id && !m.rescheduledFromMeetingId);
  const inherited =
    last &&
    last.calvanaBookingId !== b.id &&
    last.utmParams?.utm_source === tags.utm_source &&
    last.utmParams?.utm_medium === tags.utm_medium &&
    last.utmParams?.utm_campaign === tags.utm_campaign &&
    last.utmParams?.utm_content === tags.utm_content;
  if (!allowed || inherited)
    return { ...resolved, teamId: undefined, dmCloserId: undefined, resolutionStatus: "unmapped" as const };
  return resolved;
}

async function taskFromLink(
  ctx: MutationCtx,
  tenantId: Id<"tenants">,
  leadId: Id<"leads">,
  hostId: Id<"users">,
  tags: UtmParams | undefined,
  at: number,
) {
  if (!isInternalUtm(tags) || !tags?.utm_campaign || !tags.utm_content) return;
  const id = ctx.db.normalizeId("opportunities", tags.utm_campaign);
  const deal = id && (await ctx.db.get("opportunities", id));
  if (
    !deal ||
    deal.tenantId !== tenantId ||
    deal.leadId !== leadId ||
    deal.assignedCloserId !== hostId ||
    (positionOf(deal) !== "follow_up" && positionOf(deal) !== "booked")
  )
    hold("Check the return link against the original person and deal.");
  const tasks = await ctx.db
    .query("followUps")
    .withIndex("by_opportunityId_and_status_and_reason", (q) =>
      q.eq("opportunityId", deal._id).eq("status", "pending"),
    )
    .take(65);
  const noShow = tags.utm_medium === "noshow_resched";
  const eligible = tasks.filter(
    (t) =>
      t.tenantId === tenantId &&
      t.closerId === hostId &&
      t.leadId === leadId &&
      t.type === "scheduling_link" &&
      t.createdAt <= at &&
      (noShow
        ? t.reason === "no_show_follow_up" && t.sourceMeetingId === tags.utm_content
        : tags.utm_medium === "follow_up" && t._id === tags.utm_content),
  );
  if (eligible.length !== 1) hold("The original scheduling task was already used or changed.");
  const task = eligible[0];
  let from: Meeting | null = null;
  if (noShow) {
    from = task.sourceMeetingId ? await ctx.db.get("meetings", task.sourceMeetingId) : null;
    if (
      !from ||
      from.tenantId !== tenantId ||
      from.opportunityId !== deal._id ||
      from.status !== "no_show" ||
      (await ctx.db
        .query("meetings")
        .withIndex("by_rescheduledFromMeetingId", (q) => q.eq("rescheduledFromMeetingId", from!._id))
        .first())
    )
      hold("The missed call already has a replacement or was corrected.");
  }
  return { deal, task, from };
}

export async function targetDeal(
  ctx: QueryCtx,
  tenantId: Id<"tenants">,
  leadId: Id<"leads">,
  programId: Id<"tenantPrograms"> | undefined,
  now: number,
) {
  const slack = await findOpenSlackQualifiedOpportunity(ctx, { tenantId, leadId, referenceTime: now });
  // A Direct calendar makes no program promise. A verified task or a
  // qualification can identify its deal. An empty program never can.
  if (!programId) return slack ?? undefined;
  const all = await ctx.db
    .query("opportunities")
    .withIndex("by_tenantId_and_leadId", (q) => q.eq("tenantId", tenantId).eq("leadId", leadId))
    .order("desc")
    .take(129);
  if (all.length > 128) hold("Review the prospect's booking history.");
  const same = all.filter((d) => d.firstBookingProgramId === programId);
  const follow = await followUpJoinTargets(
    ctx,
    all.filter((d) => d.firstBookingProgramMappingStatus !== "direct" &&
      (!d.firstBookingProgramId || d.firstBookingProgramId === programId)),
  );
  const candidates = [
    ...same.filter((d) => positionOf(d) === "booked"),
    ...follow,
    ...(slack ? [slack] : []),
  ];
  if (candidates.length > 1) hold("More than one open deal could take this booking.");
  if (candidates.length) return candidates[0];
  // A cancellation arriving first must not strand a sibling already booked
  // by that point. Only reopen that system loss, never a human decision.
  const overlapping = same.filter(
    (d) =>
      d.createdAt <= now &&
      (d.lostAt ?? 0) >= now &&
      ["no_show", "canceled"].includes(systemLossReasonOf(d) ?? ""),
  );
  if (overlapping.length > 1) hold("Review the prior losses before attaching this booking.");
  if (
    overlapping[0] &&
    ((await hasPayment(ctx, overlapping[0]._id)) || (await hasPendingWork(ctx, overlapping[0]._id)))
  ) {
    hold("A payment or pending task prevents reopening the deal.");
  }
  return overlapping[0];
}

export function evidence(b: CalvanaBooking, at: number) {
  return {
    calvanaConfirmed: b.confirmation?.confirmed,
    calvanaFree: b.free,
    calvanaEvidence: {
      attendance: b.attendance,
      outcome: b.outcome?.status,
      updatedAt: at,
      outcomeRecordedAt: b.outcome?.recordedAt,
      outcomeRecordedBy: b.outcome?.recordedBy,
    },
  };
}

export async function bookedProgram(
  ctx: QueryCtx,
  conn: Connection,
  calendar: Connection["catalog"]["calendars"][number],
  move?: Meeting,
): Promise<BookedProgram> {
  if (move) {
    return {
      bookingProgramId: move.bookingProgramId,
      bookingProgramName: move.bookingProgramName,
      bookingProgramMappingStatus: move.bookingProgramMappingStatus ?? "unmapped",
    };
  }
  const rule = conn.mappings?.calendars.find((c) => c.calendarId === calendar.id);
  if (!rule || !calendar.active) hold("Map this calendar to an active program.");
  if (rule.programId === null) {
    if (calendar.hosts.length !== 1) hold("Direct calls need exactly one host.");
    return { bookingProgramId: undefined, bookingProgramName: undefined, bookingProgramMappingStatus: "direct" };
  }
  const program = await ctx.db.get("tenantPrograms", rule.programId);
  if (!program || program.tenantId !== conn.tenantId || program.archivedAt !== undefined)
    hold("Map this calendar to an active program.");
  return { bookingProgramId: program._id, bookingProgramName: program.name, bookingProgramMappingStatus: "mapped" };
}

export const SUBMISSION_ROUTE_MISMATCH = "Check the form, calendar and booking references.";
export const PROSPECT_MISMATCH = "The form and call identify different Calvana prospects.";
export const CONTACT_ANSWER_CONFLICT = "Check the independent email and phone match before using this form answer.";

export function submissionMismatch(
  submission: Pick<Doc<"calvanaObjects">, "bookingId" | "formId" | "routedCalendarId" | "prospectId">,
  booking: { bookingId: string; formId?: string; calendarId?: string; prospectId?: string },
) {
  return !!((submission.bookingId && submission.bookingId !== booking.bookingId) ||
    (submission.formId && submission.formId !== booking.formId) ||
    (submission.routedCalendarId && submission.routedCalendarId !== booking.calendarId) ||
    (submission.prospectId && submission.prospectId !== booking.prospectId));
}

/** Use the same contact normalization and submission checks for preview and ingestion. */
export async function bookingInputs(
  ctx: QueryCtx,
  conn: Connection,
  b: CalvanaBooking,
  route: Mappings["forms"][number] | undefined,
  move = false,
) {
  const { tenantId } = conn;
  const { prospect, calendar } = b;
  if (!prospect || !calendar || !b.bookedAt) hold("The booking has incomplete or unsupported slot details.");
  const email = prospect.email && normalizeEmail(prospect.email);
  const phone = prospect.phone ? normalizePhone(prospect.phone) : undefined;
  if (!move && (!email || isPlaceholderEmail(email)) && !phone) hold("A verified email or phone is needed.");
  const name =
    prospect.name || [prospect.firstName, prospect.lastName].filter(Boolean).join(" ") || undefined;
  const submission =
    b.submissionId &&
    (await ctx.db
      .query("calvanaObjects")
      .withIndex("by_tenantId_and_subjectId", (q) =>
        q.eq("tenantId", tenantId).eq("subjectId", b.submissionId!),
      )
      .unique());
  const { restricted, capped } = await prospectHistory(ctx, tenantId, prospect.id, b.id, submission || undefined);
  if (capped || (restricted && !move) || (submission && submission.setterReview && !move))
    hold(contactReviewRequired);
  if (
    submission &&
    !submission.deleted &&
    submissionMismatch(submission, { bookingId: b.id, formId: b.form?.id, calendarId: calendar.id, prospectId: prospect.id })
  )
    hold(submission.prospectId && submission.prospectId !== prospect.id
      ? PROSPECT_MISMATCH : SUBMISSION_ROUTE_MISMATCH);
  const answers = restricted || (submission && submission.deleted) ? [] : (b.answers ?? []);
  const answer = route?.handleQuestion && answers.find((q) => q.id === route.handleQuestion);
  if (!restricted && route?.handleQuestion && b.truncated && !answer && !(submission && submission.deleted)) {
    hold("Check the complete form answers before matching this booking.");
  }
  if (!move && answer && (answer.type !== "text" || answer.value.length > 256)) {
    hold("Review the configured social handle question before using it for identity.");
  }
  const socialHandle = answer ? { rawValue: answer.value, platform: "instagram" as const } : undefined;
  const leadIdentifiers = { email: email || undefined, rawEmail: prospect.email, phone };
  return {
    restricted, submission, answers, leadIdentifiers,
    identity: {
      tenantId, email: leadIdentifiers.email, phone, fullName: name, socialHandle,
      identifierSource: "calvana_booking" as const, createdAt: b.bookedAt,
    },
  };
}

export type ContactAnswer = { question: string; consistent: boolean };

// A copied email is one contact. Dropping it as an Instagram handle must
// never resolve a conflict, change the person, or open a new booking path.
async function contactOnlyIdentity(
  ctx: QueryCtx, identity: Awaited<ReturnType<typeof bookingInputs>>["identity"], consistent: boolean,
) {
  const submitted = await inspectBookingIdentity(ctx, identity);
  const contacts = await inspectBookingIdentity(ctx, { ...identity, socialHandle: undefined });
  const person = contacts.match?.lead;
  if (submitted.match?.lead._id !== person?._id || submitted.match?.via !== contacts.match?.via ||
      [submitted, contacts].some((r) => r.conflicts?.length || r.withholdPhone || r.potentialDuplicateLeadId))
    hold(CONTACT_ANSWER_CONFLICT);
  // Preserve the normal qualified booking and setter credit path.
  if (person && await findOpenSlackQualifiedOpportunity(ctx, {
    tenantId: identity.tenantId, leadId: person._id, referenceTime: identity.createdAt,
  })) return;
  if (!consistent || !identity.socialHandle || identity.socialHandle.rawValue.toLowerCase() !== identity.email)
    hold("Verify the Instagram answer against the original Calvana booking.");
  identity.socialHandle = undefined;
}

// A new host may reach the webhook before the next catalog check. A
// mapping is enough to isolate the receipt, never to grant membership.
async function possibleHostAddition(
  ctx: QueryCtx, conn: Connection, calendarId: string, hostId: string, route: Mappings["forms"][number],
) {
  const setup = conn.mappings;
  const cal = conn.catalog.calendars.find((c) => c.id === calendarId);
  if (!setup || !cal?.active || cal.hosts.includes(hostId) || !approved(conn) ||
      !supportedAssignment(cal.policy?.assignment)) return false;
  const members = conn.catalog.members.filter((m) => m.id === hostId);
  const assignments = setup.hosts.filter((h) => h.memberId === hostId);
  if (members.length !== 1 || !members[0].active || !members[0].takesCalls || !members[0].pickable ||
      assignments.length !== 1) return false;
  const people = await roster(ctx, conn.tenantId);
  return people.closers.some((c) => c.id === assignments[0].userId && !c.pending) &&
    !routeIssue(conn.catalog, setup, people, route);
}

// Only a single, reviewed invitation can carry this server-selected target.
// An absent deal ID commits the reviewer to a new deal on that same person.
// The admin has checked one creation against Calvana’s authenticated
// history and current invitation. Either intake channel can supply it.
// Only a phone-only decision names a person without resolving identifiers.
export type HeldTarget = {
  receiptId: Id<"calvanaReceipts">; assignment: Id<"users">; submissionId: string;
} & (
  | { kind: "setter"; personId?: Id<"leads">; dealId?: Id<"opportunities"> }
  | { kind: "person"; personId: Id<"leads">; dealId?: never }
);
export type OriginalTarget = { original: true; leadId: Id<"leads">; dealId: Id<"opportunities"> };
export type ReviewedTarget = OriginalTarget | {
  original?: false; leadId: Id<"leads">; dealId?: Id<"opportunities">;
};

// Only the verified linked-history transaction supplies this evidence.
// A time change is not a new submission, including after answer deletion.
export type ReviewedMove = {
  storedAnswers: Doc<"meetingFormResponses">[];
  verifiedAssignment?: Id<"users">;
};
export const checkCalendarHost = "Check the actual calendar, form and host against the approved route.";

export async function book(
  ctx: MutationCtx,
  conn: Connection,
  receipt: Doc<"calvanaReceipts">,
  b: CalvanaBooking,
  move?: Meeting,
  staffCreate?: Doc<"bookingCommands">,
  importUpcoming = false,
  review?: ReviewedTarget | ReviewedMove | HeldTarget,
  creation?: Pick<CalvanaEvent, "actor"> & { contactAnswer?: ContactAnswer },
) {
  const contactAnswer = creation?.contactAnswer;
  const stored = review && "storedAnswers" in review ? review.storedAnswers : undefined;
  const target = review && "leadId" in review ? review : undefined;
  const held = review && "kind" in review ? review : undefined;
  const oneCall = held?.kind === "person";
  if (held && (move || staffCreate || importUpcoming || receipt.state !== "held" || receipt.baseline ||
      receipt.proposal || !receipt.body || receipt.reviewedBy || receipt.type !== "booking.created" ||
      held.receiptId !== receipt._id || b.id !== receipt.subjectId || b.submissionId !== held.submissionId ||
      (oneCall && receipt.reason !== "phone_match_new_email")))
    hold("Review this held booking again.");
  if (stored && (!move || move.utmParams || receipt.baseline || receipt.type !== "booking.rescheduled"))
    hold("Check the original slot and its credit before moving the call.");
  const { tenantId } = conn;
  const { calendar, host, prospect, startAt, endAt } = b;
  if (
    !calendar ||
    !host ||
    !prospect ||
    !startAt ||
    !endAt ||
    endAt <= startAt ||
    !b.bookedAt ||
    b.status !== "scheduled"
  )
    hold("The booking has incomplete or unsupported slot details.");
  const now = move ? receipt.occurredAt : b.bookedAt;
  if (target && (move || staffCreate || importUpcoming || !receipt.reviewedBy ||
      (target.original ? receipt.baseline || receipt.type !== "booking.created" || !target.dealId : !receipt.baseline) ||
      receipt.proposal?.requiresOwner !== false || receipt.proposal.fromId)) {
    hold("Review the original booking again.");
  }
  const tenant = await ctx.db.get("tenants", tenantId);
  if (!tenant || tenant.status !== "active") hold("Workspace unavailable.");
  const tags = move?.utmParams ?? (staffCreate || receipt.baseline || target || stored ? undefined : safeTags(b));
  if ((receipt.baseline || target || held) && isInternalUtm(safeTags(b)))
    hold("Verify this return against its original booking task.");
  const reviewed = !!receipt.reviewedBy && !!receipt.proposal;
  if (!move && (receipt.baseline || reviewed || staffCreate) &&
      !await rosterAllowsOriginal(ctx, conn, calendar.id, host.id, now)) hold(CHANGED_ROUTE);
  if (!move && !receipt.baseline) {
    // Approval is for the displayed assignment only. A later edit can
    // restore an earlier mapping while a different proposal is on screen.
    if (reviewed && (receipt.proposal?.setupVersion !== (tenant.bookingProviderVersion ?? 0) ||
        receipt.proposalRosterAt !== conn.rosterAt)) {
      hold(CHANGED_ROUTE);
    }
    if (!reviewed && !staffCreate && !isInternalUtm(tags) &&
      (now < conn.connectedAt || !(await issuedWhileSelected(ctx, tenant, "calvana", now)))) {
      hold(OUTSIDE_BOOKING_WINDOW);
    }
    // A later setup save may have changed the program or form using the
    // same cached catalog. Keep those originals on the historical path.
    const route = conn.mappings?.forms.find((f) => f.formId === b.form?.id);
    const organic = !reviewed && !staffCreate && !importUpcoming && !target &&
      creation?.actor?.type === "prospect" && receipt.type === "booking.created" &&
      b.bookedById === null && !isInternalUtm(tags) && conn.approvedAt !== undefined && now > conn.approvedAt &&
      (route?.purpose === "program" || route?.purpose === "routing") &&
      conn.mappings?.calendars.some((c) => c.calendarId === calendar.id && c.programId !== null) &&
      conn.catalog.forms.some((f) => f.id === route.formId && f.calendars.includes(calendar.id));
    if (!held && organic && now >= conn.checkedAt && await possibleHostAddition(ctx, conn, calendar.id, host.id, route))
      hold(uncertainRoster);
    // Superseded routes belong in historical review, even when the host
    // or form has been removed. They must not block later live bookings.
    // The staff choice and the provider's booking may straddle an inspection.
    // Reviewing the receipt cannot restore an expired reservation.
    if (!held && (!reviewed || (staffCreate && conn.rosterAt !== undefined)) && conn.mappings && !(await routeStillMatches(ctx, conn, {
      calendarId: calendar.id, formId: b.form?.id, hostId: host.id,
    }, staffCreate?.createdAt ?? now, staffCreate?.version))) {
      if (organic && !await rosterWindow(ctx, conn, calendar.id, now)) hold(uncertainRoster);
      hold(CHANGED_ROUTE);
    }
  }
  const setup = conn.mappings;
  if (!setup || (!move && !conn.approvedAt)) hold("Approve the Calvana booking setup.");
  const route = setup.forms.find((f) => f.formId === b.form?.id);
  const cal = conn.catalog.calendars.find((c) => c.id === calendar.id);
  const form = conn.catalog.forms.find((f) => f.id === b.form?.id);
  const verified = review && "storedAnswers" in review ? review.verifiedAssignment : undefined;
  // The move verifier retains a prior assignment. The held-creation
  // verifier independently checks the actual host and original route.
  const retained = verified && move?.assignedCloserId === verified && move.calvanaHostId === host.id &&
    cal?.active && receipt.type === "booking.rescheduled" && !receipt.baseline && !!receipt.body;
  // A retired intake form cannot invalidate an invitation already accepted.
  // checkSlot verified the original form, calendar, host and person on moves.
  if (
    !cal || (!retained && !held && !cal.hosts.includes(host.id)) ||
    (!move && b.form && (!route || !form?.calendars.includes(calendar.id)))
  ) {
    hold(checkCalendarHost);
  }
  if (!move && route) {
    const issue = routeIssue(conn.catalog, setup, await roster(ctx, tenantId), route);
    if (issue) hold(issue);
  }
  const closer = await mappedHost(ctx, conn, host.id, move);
  if (held && held.assignment !== closer._id) hold(CHANGED_ROUTE);
  const meetingBookingProgram = await bookedProgram(ctx, conn, cal, move);
  const programId = meetingBookingProgram.bookingProgramId;
  const { restricted, submission, answers, leadIdentifiers, identity } = await bookingInputs(ctx, conn, b, route, !!move);
  const prior = !move && await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
      q.eq("tenantId", tenantId).eq("calvanaProspectId", prospect.id),
    )
    .first();
  // Leave late arrivals on the normal historical proposal path below.
  const historical = !!prior && prior.createdAt > now;
  if (contactAnswer && !historical && !(submission && submission.deleted)) {
    if (move || staffCreate || importUpcoming || review || receipt.baseline || receipt.proposal || tags ||
        receipt.type !== "booking.created" || route?.handleQuestion !== contactAnswer.question)
      hold("Check the source and mapped question for this Calvana booking.");
    await contactOnlyIdentity(ctx, identity, contactAnswer.consistent);
  }
  const { fullName: name, socialHandle } = identity;
  let lead: Doc<"leads">;
  let deal: Doc<"opportunities"> | undefined;
  let previous = move;
  let createdOpportunityId: Id<"opportunities"> | undefined;
  let slackJoinEventOpportunityId: Id<"opportunities"> | undefined;
  if (move) {
    const original = await ctx.db.get("opportunities", move.opportunityId);
    const person = original && (await ctx.db.get("leads", original.leadId));
    if (
      !original ||
      !person ||
      person.tenantId !== tenantId ||
      original.tenantId !== tenantId ||
      (move.calvanaProspectId && move.calvanaProspectId !== prospect.id)
    )
      hold("The original call does not match this person.");
    deal = original;
    lead = person;
  } else {
    if (await earlierContactDispute(ctx, receipt))
      hold("An earlier Calvana booking needs a contact review. Retry this booking after the review.");
    const person = oneCall && await ctx.db.get("leads", held.personId);
    if (oneCall && (!person || person.tenantId !== tenantId || person.status === "merged" || person.mergedIntoLeadId))
      hold("The reviewed person changed.");
    const resolution: ResolveLeadIdentityResult = person ? {
      lead: person, leadId: person._id, created: false, isNewLead: false, resolvedVia: "phone",
    } : await resolveLeadIdentity(ctx, {
      ...identity,
      createIfMissing: !target,
      createIdentifiers: false,
      initialLifecycle: { stage: "booked", at: now },
    });
    // Keep a final guard on the actual resolution, even after the read-only precheck.
    if (importUpcoming) {
      if (resolution.withheld?.length) hold("A prior review reserved this phone for someone else.");
      if (resolution.potentialDuplicateLeadId) hold("Review the similar person before importing.");
      if (!resolution.isNewLead) hold("This person already exists in Magnus.");
    }
    if (resolution.conflicts?.length) hold("The submitted identifiers match different people.");
    if (target && (resolution.isNewLead || resolution.leadId !== target.leadId ||
        resolution.withheld?.length || resolution.potentialDuplicateLeadId)) {
      hold("The reviewed person changed.");
    }
    if (held && ((resolution.isNewLead ? undefined : resolution.leadId) !== held.personId ||
        resolution.withheld?.length || resolution.potentialDuplicateLeadId))
      hold("The reviewed person changed.");
    if (resolution.withheld?.includes("phone")) leadIdentifiers.phone = undefined;
    lead = resolution.lead;
    if (prior) {
      if (target || oneCall || (held && historical)) hold("Review the prior booking for this person.");
      if (historical && !(receipt.reviewedBy && receipt.proposal)) {
        hold(LATE_BOOKING);
      }
      const seen = await ctx.db.get("opportunities", prior.opportunityId);
      if (!seen || seen.tenantId !== tenantId || seen.leadId !== lead._id) {
        hold("This Calvana prospect is already linked to someone else. Review the contact details.");
      }
    }
    if (resolution.isNewLead) {
      await emitDomainEvent(ctx, {
        tenantId,
        entityType: "lead",
        entityId: lead._id,
        eventType: "lead.created",
        source: "pipeline",
        toStatus: "active",
        occurredAt: now,
      });
    } else if (!target && !oneCall) {
      lead = await syncLeadFromBooking(ctx, lead, {
        inviteeEmail: leadIdentifiers.email,
        inviteePhone: leadIdentifiers.phone,
        inviteeName: name,
        latestCustomFields: undefined,
        now: Math.max(lead.updatedAt, now),
      });
    }
    const linked = await taskFromLink(ctx, tenantId, lead._id, closer._id, tags, now);
    if ((isInternalUtm(tags) || route?.purpose === "return") && !linked)
      hold("This booking has no matching return task.");
    // A pending Calendly task may have been copied directly from the live
    // preview after a switch. Verify the same unique return route as preview.
    const taskForm =
      linked && (linked.task.calvanaFormId ?? (await returnForm(ctx, linked.deal, closer._id))?.formId);
    if (
      linked &&
      (route?.purpose !== "return" ||
        !form ||
        taskForm !== form.id ||
        !matchesReturnProgram(linked.deal, programId ?? null))
    ) {
      hold("The link and the booked program do not agree.");
    }
    deal = linked?.deal ?? (await targetDeal(ctx, tenantId, lead._id, programId, now));
    if (held && (linked || deal?._id !== held.dealId)) hold("The reviewed deal changed.");
    if (target) {
      if (linked || deal?._id !== target.dealId || (deal && (deal.source !== "slack_qualified" ||
          deal.stage !== "qualified" || deal.outcome !== "open" ||
          (deal.assignedCloserId && deal.assignedCloserId !== closer._id)))) {
        hold("The reviewed deal changed.");
      }
    } else if (receipt.baseline && deal) hold("Review the existing deal before importing another appointment.");
    previous = linked?.from ?? undefined;
    if (linked) {
      await ctx.db.patch("followUps", linked.task._id, {
        status: "booked",
        bookedAt: now,
        calvanaBookingId: b.id,
      });
      await emitDomainEvent(ctx, {
        tenantId,
        entityType: "followUp",
        entityId: linked.task._id,
        eventType: "followUp.booked",
        source: "pipeline",
        fromStatus: "pending",
        toStatus: "booked",
        occurredAt: now,
      });
    }
    if (!deal) {
      createdOpportunityId = await ctx.db.insert("opportunities", {
        tenantId,
        leadId: lead._id,
        assignedCloserId: closer._id,
        source: "calvana",
        ...newDealStageFields("booked"),
        createdAt: now,
        updatedAt: now,
        latestActivityAt: now,
        utmParams: tags,
        potentialDuplicateLeadId: resolution.potentialDuplicateLeadId,
      });
      await insertOpportunityAggregate(ctx, createdOpportunityId);
      await emitDomainEvent(ctx, {
        tenantId,
        entityType: "opportunity",
        entityId: createdOpportunityId,
        eventType: "opportunity.created",
        source: "pipeline",
        toStatus: "booked",
        metadata: { leadId: lead._id, toOutcome: "open" },
        occurredAt: now,
      });
      deal = (await ctx.db.get("opportunities", createdOpportunityId))!;
    } else if (positionOf(deal) !== "booked") {
      // A new invitation is actionable even if an earlier call has an open
      // callback. Only a matching task link above can complete that work.
      const slack = positionOf(deal) === "qualified" || wasStaleExpiredAfter(deal, now);
      const exception = wasStaleExpiredAfter(deal, now)
        ? ("slack_stale_rejoin" as const)
        : positionOf(deal) === "lost"
          ? ("sibling_already_booked" as const)
          : undefined;
      deal = await transitionOpportunity(ctx, deal._id, {
        to: { stage: "booked" },
        source: "pipeline",
        occurredAt: now,
        exception,
        fields: {
          assignedCloserId: deal.assignedCloserId ?? closer._id,
          updatedAt: Math.max(deal.updatedAt, now),
        },
      });
      if (slack) {
        await preserveQualificationAuditMatchForScheduledMeeting(ctx, {
          tenantId,
          leadId: lead._id,
          opportunityId: deal._id,
          now,
        });
        slackJoinEventOpportunityId = deal._id;
      }
    }
  }
  if (!deal) hold("Review this booking's deal.");
  if (!createdOpportunityId) {
    // Serialize against a simultaneous result, task or payment on a sibling.
    await patchOpportunityLifecycle(ctx, deal._id, { updatedAt: Math.max(deal.updatedAt, now) });
  }
  if (submission && !submission.deleted && !move) {
    if (submission.leadId && submission.leadId !== lead._id)
      hold("The form and booking identify different people.");
    await ctx.db.patch("calvanaObjects", submission._id, {
      leadId: lead._id,
      bookingId: b.id,
      recoveryAt: undefined,
    });
  }
  const attribution = await credit(
    ctx,
    conn,
    b,
    tags,
    route,
    !!previous || historical || deal.createdAt > now,
  );
  const meetingId = await ctx.db.insert("meetings", {
    tenantId,
    opportunityId: deal._id,
    assignedCloserId: closer._id,
    bookingProvider: "calvana",
    calvanaBookingId: b.id,
    calvanaHostId: host.id,
    calvanaCalendarId: calendar.id,
    calvanaFormId: b.form?.id,
    calvanaProspectId: prospect.id,
    calvanaSubmissionId: b.submissionId ?? undefined,
    calvanaTimeZone: b.timezone,
    ...evidence(b, receipt.receivedAt),
    scheduledAt: startAt,
    durationMinutes: Math.max(1, Math.round((endAt - startAt) / 60_000)),
    status: "scheduled",
    callClassification: await callTypeForBooking(ctx, deal._id, startAt),
    leadName: lead.fullName ?? lead.email,
    createdAt: now,
    utmParams: tags,
    rescheduledFromMeetingId: previous?._id,
    ...meetingBookingProgram,
    callProgram: move?.callProgram,
    ...resolutionPatch(attribution),
  });
  const eventId = await recordInsertedBooking(ctx, {
    provider: "calvana",
    tenantId,
    opportunityForFirstBooking: deal,
    meetingId,
    scheduledAt: startAt,
    meetingBookingProgram,
    utmParams: tags,
    resolvedAttribution: attribution,
    lead,
    leadIdentifiers: move || target || oneCall ? {} : leadIdentifiers,
    socialHandle: move || target || oneCall ? undefined : socialHandle,
    bookingQuestionsAndAnswers: stored || oneCall ? [] : answers.map((q) => ({ question: q.label, answer: q.value })),
    preserveLeadFields: restricted || !!target || !!stored || oneCall,
    createdOpportunityId,
    slackJoinEventOpportunityId,
    receivedAt: receipt.receivedAt,
    now,
  });
  await recordBookingSettlement(ctx, {
    tenantId, meetingId, opportunityId: deal._id, leadId: lead._id, eventId,
  }, { provider: "calvana", kind: "created", receipt, workspaceId: conn.workspaceId, bookingId: b.id });
  if (stored && !restricted) {
    if (submission && submission.deleted && stored.length) hold("Check the deleted form submission.");
    for (const { _id, _creationTime, ...answer } of stored) {
      if (answer.tenantId !== tenantId || answer.leadId !== lead._id || answer.opportunityId !== deal._id)
        hold("Check the original meeting’s form responses.");
      await ctx.db.insert("meetingFormResponses", { ...answer, meetingId });
    }
  }
  return { meetingId, leadId: lead._id };
}
