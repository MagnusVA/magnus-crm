import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { preserveQualificationAuditMatchForScheduledMeeting } from "../leadGen/auditMatching";
import { resolveLeadIdentity } from "../leads/identityResolution";
import { normalizeEmail, normalizePhone, isPlaceholderEmail } from "../lib/normalization";
import { newDealStageFields } from "../opportunities/dealState";
import { systemLossReasonOf } from "../opportunities/stages";
import { followUpJoinTargets, positionOf } from "../pipeline/bookingTargets";
import { findOpenSlackQualifiedOpportunity, wasStaleExpiredAfter } from "../pipeline/slackJoinLookup";
import { recordInsertedBooking, syncLeadFromBooking } from "../pipeline/inviteeCreated";
import { emitDomainEvent } from "../lib/domainEvents";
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
import { roster, routeIssue } from "./catalog";
import { returnForm } from "./links";
import type { CalvanaBooking } from "./events";
import type { Mappings } from "./schema";

type Connection = Doc<"calvanaConnections">;
type Meeting = Doc<"meetings">;
// These reviews cannot restore chronological order. Do not stall a later
// valid booking while an admin decides whether to import the old one.
export const OUTSIDE_BOOKING_WINDOW = "Booking from an earlier link or outside the active booking window.";
export const LATE_BOOKING =
  "A later booking has already been recorded. Verify the earlier booking before attaching it without new credit.";
export function hold(reason: string): never {
  throw new ConvexError("Hold: " + reason);
}

export async function mappedHost(ctx: MutationCtx, conn: Connection, memberId: string) {
  const member = conn.catalog.members.find((m) => m.id === memberId);
  const link = conn.mappings?.hosts.find((h) => h.memberId === memberId);
  if (!member?.active || !member.takesCalls || !link) hold("Link the Calvana host to a closer.");
  const user = await ctx.db.get("users", link.userId);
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

function safeTags(booking: CalvanaBooking) {
  const tags = extractUtmParams(booking.urlParams);
  if (!tags) return;
  for (const name of Object.keys(tags) as (keyof UtmParams)[]) {
    const value = tags[name];
    if (!value || value.length > 256 || /[\x00-\x1F@]|:\/\//.test(value)) delete tags[name];
  }
  return Object.keys(tags).length ? tags : undefined;
}

async function credit(
  ctx: MutationCtx,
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
  const allowed =
    team &&
    team.tenantId === tenantId &&
    (route.teamIds.includes(team._id) || (route.shared && team.usesSharedEventTypes !== false));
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

async function targetDeal(
  ctx: MutationCtx,
  tenantId: Id<"tenants">,
  leadId: Id<"leads">,
  programId: Id<"tenantPrograms">,
  now: number,
) {
  const all = await ctx.db
    .query("opportunities")
    .withIndex("by_tenantId_and_leadId", (q) => q.eq("tenantId", tenantId).eq("leadId", leadId))
    .order("desc")
    .take(129);
  if (all.length > 128) hold("Review the prospect's booking history.");
  const same = all.filter((d) => d.firstBookingProgramId === programId);
  const follow = await followUpJoinTargets(
    ctx,
    all.filter((d) => !d.firstBookingProgramId || d.firstBookingProgramId === programId),
  );
  const slack = await findOpenSlackQualifiedOpportunity(ctx, { tenantId, leadId, referenceTime: now });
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

export async function book(
  ctx: MutationCtx,
  conn: Connection,
  receipt: Doc<"calvanaReceipts">,
  b: CalvanaBooking,
  move?: Meeting,
  staffCreate = false,
) {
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
  const tenant = await ctx.db.get("tenants", tenantId);
  if (!tenant || tenant.status !== "active") hold("Workspace unavailable.");
  const tags = move?.utmParams ?? (staffCreate || receipt.baseline ? undefined : safeTags(b));
  if (receipt.baseline && isInternalUtm(safeTags(b)))
    hold("Verify this return against its original booking task.");
  if (!move && !receipt.reviewedAt && !staffCreate && !isInternalUtm(tags)) {
    if (now < conn.connectedAt || !(await issuedWhileSelected(ctx, tenant, "calvana", now)))
      hold(OUTSIDE_BOOKING_WINDOW);
  }
  const setup = conn.mappings;
  if (!setup || (!move && !conn.approvedAt)) hold("Approve the Calvana booking setup.");
  const route = setup.forms.find((f) => f.formId === b.form?.id);
  const cal = conn.catalog.calendars.find((c) => c.id === calendar.id);
  const form = conn.catalog.forms.find((f) => f.id === b.form?.id);
  // A retired intake form cannot invalidate an invitation already accepted.
  // checkSlot verified the original form, calendar, host and person on moves.
  if (
    !cal?.hosts.includes(host.id) ||
    (!move && b.form && (!route || !form?.calendars.includes(calendar.id)))
  ) {
    hold("Check the actual calendar, form and host against the approved route.");
  }
  if (!move && route) {
    const issue = routeIssue(conn.catalog, setup, await roster(ctx, tenantId), route);
    if (issue) hold(issue);
  }
  const closer = await mappedHost(ctx, conn, host.id);
  const programId =
    move?.bookingProgramId ?? setup.calendars.find((c) => c.calendarId === calendar.id)?.programId;
  const program = programId && (await ctx.db.get("tenantPrograms", programId));
  if (!program || program.tenantId !== tenantId || (!move && program.archivedAt))
    hold("Map this calendar to an active program.");
  const meetingBookingProgram = {
    bookingProgramId: program._id,
    bookingProgramName: program.name,
    bookingProgramMappingStatus: "mapped" as const,
  };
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
  if (
    submission &&
    !submission.deleted &&
    ((submission.bookingId && submission.bookingId !== b.id) ||
      (submission.formId && submission.formId !== b.form?.id) ||
      (submission.routedCalendarId && submission.routedCalendarId !== calendar.id) ||
      (submission.prospectId && submission.prospectId !== prospect.id))
  )
    hold("Submission and call do not match.");
  const answers = submission && submission.deleted ? [] : (b.answers ?? []);
  const answer = route?.handleQuestion && answers.find((q) => q.id === route.handleQuestion);
  if (route?.handleQuestion && b.truncated && !answer && !(submission && submission.deleted)) {
    hold("Check the complete form answers before matching this booking.");
  }
  if (!move && answer && (answer.type !== "text" || answer.value.length > 256)) {
    hold("Review the configured social handle question before using it for identity.");
  }
  const socialHandle = answer ? { rawValue: answer.value, platform: "instagram" as const } : undefined;
  const leadIdentifiers = { email: email || undefined, rawEmail: prospect.email, phone };
  let lead: Doc<"leads">;
  let deal: Doc<"opportunities"> | undefined;
  let previous = move;
  let historical = false;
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
    const resolution = await resolveLeadIdentity(ctx, {
      tenantId,
      email: leadIdentifiers.email,
      phone,
      fullName: name,
      socialHandle,
      identifierSource: "calvana_booking",
      createdAt: now,
      createIdentifiers: false,
      initialLifecycle: { stage: "booked", at: now },
    });
    if (resolution.conflicts?.length) hold("The submitted identifiers match different people.");
    if (resolution.withheld?.includes("phone")) leadIdentifiers.phone = undefined;
    lead = resolution.lead;
    const prior = await ctx.db
      .query("meetings")
      .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
        q.eq("tenantId", tenantId).eq("calvanaProspectId", prospect.id),
      )
      .first();
    if (prior) {
      historical = prior.createdAt > now;
      if (historical && !receipt.reviewedBy) {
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
    } else {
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
        (linked.deal.firstBookingProgramId && linked.deal.firstBookingProgramId !== program._id))
    ) {
      hold("The link and the booked program do not agree.");
    }
    deal = linked?.deal ?? (await targetDeal(ctx, tenantId, lead._id, program._id, now));
    if (receipt.baseline && deal) hold("Review the existing deal before importing another appointment.");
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
    ...resolutionPatch(attribution),
  });
  await recordInsertedBooking(ctx, {
    provider: "calvana",
    tenantId,
    opportunityForFirstBooking: deal,
    meetingId,
    scheduledAt: startAt,
    meetingBookingProgram,
    utmParams: tags,
    resolvedAttribution: attribution,
    lead,
    leadIdentifiers: move ? {} : leadIdentifiers,
    socialHandle: move ? undefined : socialHandle,
    bookingQuestionsAndAnswers: answers.map((q) => ({ question: q.label, answer: q.value })),
    createdOpportunityId,
    slackJoinEventOpportunityId,
    receivedAt: receipt.receivedAt,
    now,
  });
  return { meetingId, leadId: lead._id };
}
