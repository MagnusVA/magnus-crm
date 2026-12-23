import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, type MutationCtx, type QueryCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { outsideHostPool } from "./transferProtection";
import { getCalvana, issuedWhileSelected } from "../lib/bookingProvider";
import { open } from "./api";
import { heldWhileBooked, hasOtherScheduledCall, hasPayment, hasPendingWork } from "../lib/bookingSlots";
import { patchMeetingLifecycle } from "../lib/meetingLifecycle";
import { attributionsForMeeting, bookingCloserOf } from "../lib/attribution/dealAttributions";
import { lastCalvanaTransfer } from "./transferCredit";
import { joinLockKey } from "../lib/teamMembers";
import { emitDomainEvent } from "../lib/domainEvents";
import { recordBookingSettlement } from "../pipeline/bookingSettlements";
import { missedMeetingLoss, transitionOpportunity } from "../lib/opportunityActivity";
import { systemLossReasonOf } from "../opportunities/stages";
import { requestMeetingProjection } from "../operations/meetingStats";
import { positionOf } from "../pipeline/bookingTargets";
import {
  book, evidence, hold, mappedHost, PROSPECT_MISMATCH, safeTags, SUBMISSION_ROUTE_MISMATCH,
  type ContactAnswer, type HeldTarget, type OriginalTarget, type ReviewedMove,
} from "./bookings";
import { carriedReview } from "./trackedCredit";
import { waitingForRoster } from "./rosterHistory";
import { contact, parseCalvanaEvent, repeatedContactEmail, type CalvanaEvent } from "./events";
import { findCalvanaFormLead } from "../leads/identityResolution";
import { assertContactMatches } from "./contacts";
import { retainedCreation } from "./inbox";
import { contactReviewRequired, objectState, prospectHistory, slotContact } from "./objects";
import { canonical, predatesImport } from "./cancellation";
import { isRecord } from "../lib/payloadExtraction";

type BookingEvent = Pick<
  Extract<CalvanaEvent, { kind: "booking" }>,
  "type" | "booking" | "timestamp" | "previous" | "exactCampaign" | "actor"
> & { contactAnswer?: ContactAnswer };
type ObjectState = Doc<"calvanaObjects">;
type Applied = { meetingId?: Id<"meetings">; leadId?: Id<"leads">; ignored?: boolean; deleted?: boolean };

function checkSlot(m: Doc<"meetings">, event: BookingEvent, deletedForm: boolean) {
  const { booking, previous, type } = event;
  const moved = type === "booking.rescheduled" || type === "booking.brought_forward";
  const transfer = type === "booking.host_changed";
  const restore = type === "booking.restored";
  if (
    !booking.host ||
    !booking.startAt ||
    !booking.endAt ||
    booking.calendar?.id !== m.calvanaCalendarId ||
    booking.prospect?.id !== m.calvanaProspectId ||
    (!deletedForm && booking.form?.id !== m.calvanaFormId) ||
    booking.endAt <= booking.startAt
  ) {
    hold("The booking details do not match the original person and calendar.");
  }
  const start = moved
    ? previous?.startAt
    : restore
      ? (previous?.startAt ?? booking.startAt)
      : booking.startAt;
  const end = moved ? previous?.endAt : restore ? (previous?.endAt ?? booking.endAt) : booking.endAt;
  // Same-host moves omit the unchanged host from data.previous.
  const host = transfer
    ? previous?.host?.id
    : moved || restore
      ? (previous?.host?.id ?? booking.host.id)
      : booking.host.id;
  if (
    start !== m.scheduledAt ||
    !end ||
    Math.round((end - start) / 60_000) !== m.durationMinutes ||
    host !== m.calvanaHostId
  )
    hold("A prior move or transfer is missing. Replay the booking history.");
  const expected =
    type === "booking.cancelled"
      ? "cancelled"
      : restore || moved || transfer
        ? "scheduled"
        : m.status === "canceled"
          ? "cancelled"
          : "scheduled";
  if (booking.status !== expected) hold("Review a missing change to the booking status.");
  if (previous?.status && previous.status !== (m.status === "canceled" ? "cancelled" : "scheduled")) {
    hold("The previous booking status does not match the current slot.");
  }
}

// The review preview and normal event application must agree on whether
// the cancellation itself closes the deal or leaves an owner decision.
export async function cancellationClosesDeal(
  ctx: QueryCtx, m: Doc<"meetings">, deal: Doc<"opportunities">,
  blockers: { settled: boolean; siblings: boolean; tasks: boolean },
) {
  return !blockers.settled && !!m.assignedCloserId && m.assignedCloserId === deal.assignedCloserId &&
    !blockers.siblings && !blockers.tasks && positionOf(deal) === "booked" && !(await heldWhileBooked(ctx, m));
}

// Each slot, including a replacement, has its own immutable booking
// credit. A legacy transfer chain may already have overwritten its marker.
export async function originalCloser(ctx: QueryCtx, meeting: Doc<"meetings">, row: Doc<"calvanaReceipts">) {
  const tenantId = meeting.tenantId;
  const credit = bookingCloserOf(meeting, await attributionsForMeeting(ctx, tenantId, meeting._id));
  const check = "Verify the original booking closer before changing this call’s host.";
  if (!credit) hold(check);
  if (credit.userId !== (meeting.reassignedFromCloserId ?? meeting.assignedCloserId)) {
    if (!meeting.reassignedFromCloserId ||
        (await lastCalvanaTransfer(ctx, meeting, credit.userId, row))?.from !== meeting.reassignedFromCloserId) hold(check);
  }
  const user = await ctx.db.get("users", credit.userId);
  if (user?.tenantId !== tenantId) hold(check);
  const from = credit.teamMemberId;
  if (from && (await ctx.db.get("teamMembers", from))?.tenantId !== tenantId) hold(check);
  if (from && from !== user.teamMemberId) {
    // An approved join moves logins before it repoints their booking rows.
    const into = user.teamMemberId;
    if (!into || (await ctx.db.get("teamMembers", into))?.tenantId !== tenantId) hold(check);
    const key = joinLockKey({ fromTeamMemberId: from, intoTeamMemberId: into });
    const locks = await ctx.db.query("teamReviewDecisions")
      .withIndex("by_tenantId_and_key", (q) => q.eq("tenantId", tenantId).eq("key", key)).take(2);
    if (locks.length !== 1) hold(check);
  }
  return credit.userId;
}

export async function applySlot(
  ctx: MutationCtx,
  conn: Doc<"calvanaConnections">,
  object: ObjectState,
  row: Doc<"calvanaReceipts">,
  event: BookingEvent,
  staffCreate?: Doc<"bookingCommands">,
  importUpcoming = false,
  target?: OriginalTarget | ReviewedMove | HeldTarget,
  transfer?: { from: Id<"users">; to: Id<"users">; booked: Id<"users">; elapsed: boolean },
): Promise<Applied> {
  const { tenantId } = conn;
  const { type, booking: b, timestamp: at } = event;
  if (transfer && (type !== "booking.host_changed" || row.type !== type || !object.meetingId ||
      row.baseline || !row.body || row.reviewedBy || row.protectedDelivery || staffCreate || target || importUpcoming))
    hold(outsideHostPool);
  const approvedMove = target && "storedAnswers" in target ? target : undefined;
  if (approvedMove && (type !== "booking.rescheduled" || !object.meetingId || row.baseline))
    hold("Review the move against the original invitation.");
  if (
    !row.baseline &&
    object.baselineAt !== undefined &&
    at <= object.baselineAt &&
    type !== "booking.created"
  ) {
    hold(predatesImport);
  }
  if (!object.meetingId) {
    if (type !== "booking.created") hold("The original booking is missing. Sync its history first.");
    const carried = event.exactCampaign && !target && !staffCreate && !row.baseline
      ? await carriedReview(ctx, conn, b, safeTags(b)) : undefined;
    const created = await book(ctx, conn, row, carried ? { ...b, urlParams: undefined } : b,
      undefined, staffCreate, importUpcoming, target, event);
    await ctx.db.patch("calvanaObjects", object._id, { prospectId: b.prospect?.id, formId: b.form?.id, ...carried });
    return created;
  }
  if (type === "booking.created") return { meetingId: object.meetingId, ignored: true };
  const m = await ctx.db.get("meetings", object.meetingId);
  if (!m || m.tenantId !== tenantId || m.calvanaBookingId !== b.id) hold("Original slot not found.");
  const deal = await ctx.db.get("opportunities", m.opportunityId);
  if (!deal || deal.tenantId !== tenantId) hold("The original deal was removed or merged.");
  const contactState = await slotContact(ctx, conn, m, b);
  if (contactState === "conflict") hold(contactReviewRequired);
  checkSlot(m, event, contactState === "deleted");
  const current = { meetingId: m._id, leadId: deal.leadId };
  const info = evidence(b, row.receivedAt);
  // Moving or restoring the same reviewed invitation cannot introduce
  // campaign data that was deliberately kept off its first meeting.
  const replacementBooking = {
    ...b,
    ...(object.reviewedSourceDigest && { urlParams: undefined }),
    // Keep the original references for cleanup and future slot changes.
    ...(contactState === "deleted" && {
      form: { id: m.calvanaFormId! }, submissionId: m.calvanaSubmissionId!, answers: [],
    }),
  };
  const restore = type === "booking.restored";
  const cancel = type === "booking.cancelled";
  const move = type === "booking.rescheduled" || type === "booking.brought_forward";
  if (!restore && !move && !cancel && type !== "booking.host_changed") {
    // Never manufacture a result, Fathom match, suggestion or proof exception.
    await ctx.db.patch("meetings", m._id, info);
    return current;
  }
  const settled = positionOf(deal) === "won" || (await hasPayment(ctx, deal._id));
  // A sale on a sibling leaves this invitation live. Keep following its
  // signed moves, transfers and cancellation without changing the sale.
  if (
    (restore ? m.status !== "canceled" : m.status !== "scheduled") ||
    (settled && (restore || row.baseline))
  ) {
    hold("The call has a result, payment or later decision. Review it before applying this change.");
  }
  // A verified change of time keeps the existing assignment. Process it
  // while the live invitation still confirms this exact move, including
  // after an import. A new host or a restored booking has to wait.
  if ((restore || type === "booking.host_changed" || (move && b.host?.id !== m.calvanaHostId)) &&
      m.calvanaCalendarId && conn.rosterPending?.calendarIds.includes(m.calvanaCalendarId))
    hold(waitingForRoster);
  const siblings = await hasOtherScheduledCall(ctx, m);
  const tasks = await hasPendingWork(ctx, deal._id);
  if (restore) {
    if (object.cancellationReviewId) {
      await ctx.db.patch("calvanaObjects", object._id, { cancellationReviewId: undefined });
    }
    if (m.calvanaCancellationLoss) {
      if (
        systemLossReasonOf(deal) !== "canceled" ||
        m.canceledAt !== deal.lostAt ||
        siblings ||
        tasks ||
        deal.updatedAt > (m.canceledAt ?? 0)
      ) {
        hold("The cancellation no longer owns this deal's loss.");
      }
      await transitionOpportunity(ctx, deal._id, {
        to: { stage: "booked" },
        exception: "calvana_restored",
        fields: { updatedAt: at, cancellationReason: undefined },
        source: "pipeline",
        occurredAt: at,
      });
    } else if (positionOf(deal) === "lost") hold("A different decision closed this deal.");
    if (b.startAt !== m.scheduledAt || b.endAt !== m.scheduledAt + m.durationMinutes * 60_000) {
      const newSlot = await book(ctx, conn, row, replacementBooking, m);
      await requestMeetingProjection(ctx, tenantId, m._id);
      return newSlot;
    }
  }
  if (move || cancel) {
    const lost = cancel && await cancellationClosesDeal(ctx, m, deal, { settled, siblings, tasks });
    await patchMeetingLifecycle(ctx, m._id, {
      status: "canceled",
      canceledAt: at,
      calvanaCancellationLoss: lost,
      ...(cancel ? info : {}),
    });
    await emitDomainEvent(ctx, {
      tenantId,
      entityType: "meeting",
      entityId: m._id,
      eventType: "meeting.canceled",
      source: "pipeline",
      fromStatus: "scheduled",
      toStatus: "canceled",
      occurredAt: at,
      metadata: { source: "calvana", opportunityId: deal._id, moved: move },
    });
    // The slot really was cancelled. Surface the remaining owner decision
    // without holding back further changes to the provider's invitation.
    if (cancel && !lost && !settled && !siblings && !tasks && positionOf(deal) === "booked") {
      await ctx.db.patch("calvanaObjects", object._id, { cancellationReviewId: row._id });
    }
    if (lost) {
      await transitionOpportunity(ctx, deal._id, {
        to: { stage: "closed", outcome: "lost" },
        fields: { updatedAt: Math.max(at, deal.updatedAt), ...missedMeetingLoss("canceled", at) },
        source: "pipeline",
        occurredAt: at,
      });
    }
    if (move) {
      const replacement = await book(ctx, conn, row, replacementBooking, m, undefined, false, approvedMove);
      await requestMeetingProjection(ctx, tenantId, m._id);
      return replacement;
    }
    return current;
  }
  const newHostId = b.host?.id;
  const calendar = conn.catalog.calendars.find((c) => c.id === m.calvanaCalendarId);
  if (!calendar || !newHostId || !(transfer ? calendar.active : calendar.hosts.includes(newHostId)))
    hold(outsideHostPool);
  const closer = await mappedHost(ctx, conn, newHostId);
  const reassigned = closer._id !== m.assignedCloserId;
  const original = reassigned ? await originalCloser(ctx, m, row) : undefined;
  if (transfer) {
    if (m.assignedCloserId !== transfer.from || closer._id !== transfer.to || original !== transfer.booked ||
        !m.calvanaEvidence) hold(outsideHostPool);
    // Publication order can differ from receipt order. A pure transfer
    // cannot undo newer clock evidence or change the confirmation.
    info.calvanaEvidence.updatedAt = Math.max(m.calvanaEvidence.updatedAt, row.receivedAt);
    if (transfer.elapsed || m.calvanaEvidence.attendance === "unknown") info.calvanaEvidence.attendance = "unknown";
  }
  await patchMeetingLifecycle(ctx, m._id, {
    ...info,
    assignedCloserId: closer._id,
    calvanaHostId: newHostId,
    ...(reassigned ? { reassignedFromCloserId: original } : {}),
    ...(restore
      ? { status: "scheduled" as const, canceledAt: undefined, calvanaCancellationLoss: undefined }
      : {}),
  });
  // Calvana controls the invitation. Only an authorized handoff in Magnus
  // can transfer access to the deal, payments and the rest of its meetings.
  const eventId = await emitDomainEvent(ctx, {
    tenantId,
    entityType: "meeting",
    entityId: m._id,
    eventType: restore ? "meeting.restored" : "meeting.reassigned",
    source: "pipeline",
    fromStatus: m.status,
    toStatus: "scheduled",
    occurredAt: at,
    metadata: {
      source: "calvana",
      opportunityId: deal._id,
      fromCloserId: m.assignedCloserId,
      toCloserId: closer._id,
    },
  });
  if (restore) {
    await recordBookingSettlement(ctx, {
      tenantId, meetingId: m._id, opportunityId: deal._id, leadId: deal.leadId, eventId,
    }, { provider: "calvana", kind: "restored", receipt: row, workspaceId: conn.workspaceId, bookingId: b.id });
  }
  return current;
}

// One submission can be copied to many replacement slots. Keep the deletion
// marker forever and clear bounded batches, including long custom forms.
async function removeAnswers(ctx: MutationCtx, obj: ObjectState, cursor: string | null = null) {
  const page = await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_calvanaSubmissionId", (q) =>
      q.eq("tenantId", obj.tenantId).eq("calvanaSubmissionId", obj.subjectId),
    )
    .paginate({ cursor, numItems: 8 });
  let repeat = false;
  for (const meeting of page.page) {
    const answers = await ctx.db
      .query("meetingFormResponses")
      .withIndex("by_meetingId", (q) => q.eq("meetingId", meeting._id))
      .take(65);
    for (const answer of answers.slice(0, 64)) {
      if (answer.tenantId !== obj.tenantId) hold("Review the submission's tenant before removing answers.");
      await ctx.db.delete("meetingFormResponses", answer._id);
    }
    repeat ||= answers.length > 64;
  }
  if (repeat || !page.isDone) {
    await ctx.scheduler.runAfter(0, internal.calvana.apply.clearDeletedAnswers, {
      id: obj._id,
      cursor: repeat ? cursor : page.continueCursor,
    });
  }
}

export const clearDeletedAnswers = internalMutation({
  args: { id: v.id("calvanaObjects"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, cursor }): Promise<void> => {
    const object = await ctx.db.get("calvanaObjects", id);
    if (object?.deleted && object.subjectId.startsWith("sub_")) await removeAnswers(ctx, object, cursor);
  },
});

async function applyActivity(
  ctx: MutationCtx,
  conn: Doc<"calvanaConnections">,
  object: ObjectState,
  e: Exclude<CalvanaEvent, { kind: "booking" }>,
  details: ReturnType<typeof contact>,
): Promise<Applied> {
  if (e.kind === "unknown" || object.deleted) return { ignored: true };
  if (e.type === "submission.deleted" || e.type === "note.deleted") {
    if (e.kind === "submission") await removeAnswers(ctx, object);
    await ctx.db.patch("calvanaObjects", object._id, {
      authorId: undefined,
      progress: undefined,
      prospectId: undefined,
      bookingId: undefined,
      recoveryAt: undefined,
      submittedAt: undefined,
      routedCalendarId: undefined,
      formId: undefined,
      leadId: undefined,
    });
    return { deleted: true };
  }
  if (e.kind === "submission" && object.setterReview) hold(contactReviewRequired);
  const prospectId =
    e.kind === "prospect" ? e.subjectId : e.kind === "note" ? e.note.prospectId : e.submission.prospectId;
  // A meeting can belong to someone other than the Calvana contact. Keep
  // their existing links, and never use this meeting to attribute activity.
  const { latest: meeting, restricted, capped } = await prospectHistory(ctx, conn.tenantId,
    prospectId, object, object.prospectId, object.bookingId, e.kind === "submission" ? e.submission.bookingId : undefined);
  if (restricted) {
    if (capped || e.kind === "submission") hold(contactReviewRequired);
    if (e.kind === "prospect" && e.prospect.spam !== undefined)
      await ctx.db.patch("calvanaObjects", object._id, { spam: e.prospect.spam });
    return { ignored: true };
  }
  if (!prospectId) return { ignored: true };
  const deal = meeting && (await ctx.db.get("opportunities", meeting.opportunityId));
  let leadId = deal?.tenantId === conn.tenantId ? deal.leadId : object.leadId;
  if (e.kind === "submission") {
    const sub = e.submission;
    const route = conn.mappings?.forms.find((f) => f.formId === sub.form?.id);
    if (!route || !conn.approvedAt) {
      if (object.recoveryAt) await ctx.db.patch("calvanaObjects", object._id, { recoveryAt: undefined });
      return { ignored: true };
    }
    const form = conn.catalog.forms.find((f) => f.id === route.formId);
    if (sub.routedCalendar && !form?.calendars.includes(sub.routedCalendar.id))
      hold("Review the destination of this form.");
    if (e.type === "submission.booked" && !sub.bookingId) hold("This submission is missing its booking.");
    if (sub.bookingId) {
      const booking = await objectState(ctx, conn.tenantId, sub.bookingId);
      const slot = booking?.meetingId && (await ctx.db.get("meetings", booking.meetingId));
      if (
        slot &&
        (slot.calvanaSubmissionId !== sub.id ||
          slot.calvanaProspectId !== prospectId ||
          slot.calvanaFormId !== sub.form?.id ||
          slot.tenantId !== conn.tenantId ||
          (sub.routedCalendar && slot.calvanaCalendarId !== sub.routedCalendar.id))
      )
        hold(slot.tenantId === conn.tenantId && slot.calvanaProspectId && slot.calvanaProspectId !== prospectId
          ? PROSPECT_MISMATCH : SUBMISSION_ROUTE_MISMATCH);
    }
    const submittedAt = sub.createdAt ?? object.submittedAt ?? sub.updatedAt ?? e.timestamp;
    if (!sub.bookingId) {
      const tenant = await ctx.db.get("tenants", conn.tenantId);
      if (
        !tenant ||
        submittedAt < conn.connectedAt ||
        !(await issuedWhileSelected(ctx, tenant, "calvana", submittedAt))
      ) {
        // Keep the receipt without prospecting on another provider's time.
        await ctx.db.patch("calvanaObjects", object._id, { submittedAt, recoveryAt: undefined });
        return { ignored: true };
      }
    }
    const eligible =
      sub.status === "partial" &&
      !sub.bookingId &&
      sub.qualified !== false &&
      e.type === "submission.abandoned" &&
      route.purpose !== "return" &&
      (!meeting || meeting.createdAt < submittedAt) &&
      !(await objectState(ctx, conn.tenantId, prospectId))?.spam;
    // No person is created from an incomplete form. Strong evidence may
    // record a single touch on an existing person, never a sale or DM credit.
    if (
      !object.leadId &&
      !sub.bookingId &&
      (sub.status === "partial" || sub.status === "completed") &&
      sub.qualified !== false &&
      details &&
      (details.email || details.phone) &&
      !(await objectState(ctx, conn.tenantId, prospectId))?.spam
    ) {
      const linked = await findCalvanaFormLead(ctx, {
        tenantId: conn.tenantId,
        email: details.email,
        phone: details.phone,
        fullName: details.name,
      });
      if (linked) {
        if (leadId && linked !== leadId) hold("Review conflicting form identifiers.");
        leadId = linked;
        await emitDomainEvent(ctx, {
          tenantId: conn.tenantId,
          entityType: "lead",
          entityId: leadId,
          eventType: "lead.calvana_form",
          source: "pipeline",
          occurredAt: submittedAt,
          skipAnalytics: true,
        });
      }
    }
    await ctx.db.patch("calvanaObjects", object._id, {
      prospectId,
      formId: sub.form?.id,
      progress: sub.status,
      bookingId: sub.bookingId ?? undefined,
      routedCalendarId: sub.routedCalendar?.id,
      submittedAt,
      recoveryAt: eligible ? e.timestamp : undefined,
    });
  } else if (e.kind === "prospect") {
    if (!leadId) {
      const linked = await ctx.db
        .query("calvanaObjects")
        .withIndex("by_tenantId_and_prospectId", (q) =>
          q.eq("tenantId", conn.tenantId).eq("prospectId", prospectId),
        )
        .first();
      if (!linked && e.prospect.spam !== true) return { ignored: true };
      leadId = linked?.setterReview ? undefined : linked?.leadId;
    }
    if (leadId && details && !e.prospect.spam) {
      try {
        await assertContactMatches(ctx, conn.tenantId, leadId, details);
      } catch {
        hold("Review conflicting identifiers before using this Calvana contact.");
      }
    }
    await ctx.db.patch("calvanaObjects", object._id, { prospectId, spam: e.prospect.spam });
  } else {
    if (!leadId) return { ignored: true };
    await ctx.db.patch("calvanaObjects", object._id, { prospectId, authorId: e.note.authorId ?? undefined });
  }
  return { leadId };
}

// Completing an unrelated truncated answer replaces the whole answer list.
// Authenticate the selected answer against the original delivery before using
// either projection. The marker stays inside this mutation.
async function creationContactAnswer(
  conn: Doc<"calvanaConnections">, row: Doc<"calvanaReceipts">, event: BookingEvent, fields: unknown,
) {
  if (event.type !== "booking.created" || row.baseline || row.proposal ||
      !isRecord(fields) || fields.channel !== null || fields.setter !== null || fields.booked_by !== null ||
      !isRecord(fields.url_params) || Object.keys(fields.url_params).length) return;
  const route = conn.mappings?.forms.find((f) => f.formId === event.booking.form?.id);
  const question = route?.handleQuestion;
  if (!question || route?.purpose === "return") return;
  const source = await retainedCreation(conn, row);
  // Defer any hold until book() has checked the booking window, routing and
  // any independently qualified deal. A simple Retry carries no proposal.
  if (!source) return { question, consistent: false };
  const original = JSON.parse(source.raw).data.object;
  const repeated = repeatedContactEmail(original, question);
  if (repeated !== repeatedContactEmail(fields, question)) return { question, consistent: false };
  if (!repeated) return;
  const selected = (raw: Record<string, unknown>) => ({
    ...raw, answers: Array.isArray(raw.answers) ? raw.answers.filter((a) => a?.question_id === question) : [],
  });
  return { question, consistent: canonical(selected(original)) === canonical(selected(fields)) };
}

export const event = internalMutation({
  args: {
    id: v.id("calvanaReceipts"),
    raw: v.string(),
    generation: v.number(),
    commandId: v.optional(v.id("bookingCommands")),
    importUpcoming: v.optional(v.boolean()),
  },
  handler: async (ctx, { id, raw, generation, commandId, importUpcoming }): Promise<Applied> => {
    const row = await ctx.db.get("calvanaReceipts", id);
    const payload = JSON.parse(raw);
    const e = parseCalvanaEvent(payload);
    if (
      !row ||
      e.test ||
      row.eventId !== e.id ||
      row.type !== e.type ||
      row.workspaceId !== e.workspaceId ||
      row.revision !== e.revision ||
      row.subjectId !== (e.subjectId ?? e.id) ||
      row.protectedDelivery ||
      row.state !== "pending"
    ) {
      throw new Error("Invalid event receipt");
    }
    const conn = await getCalvana(ctx, row.tenantId);
    const object = await objectState(ctx, row.tenantId, row.subjectId);
    if (
      !conn ||
      conn.workspaceId !== row.workspaceId ||
      conn.generation !== generation ||
      !object ||
      object.linkedConflict ||
      object.canceledBeforeImport ||
      object.applied >= e.revision
    )
      throw new Error("Obsolete delivery");
    if (e.type === "submission.deleted" && (
      e.kind !== "submission" || !e.submission.deleted || payload.data.previous !== null ||
      row.baseline || row.fromLog === undefined || !row.body || row.occurredAt !== e.timestamp ||
      object.workspaceId !== row.workspaceId || await open(conn, "event:" + row.eventId, row.body) !== raw
    )) throw new Error("Invalid submission deletion");
    if (e.kind !== "booking")
      return applyActivity(
        ctx,
        conn,
        object,
        e,
        e.kind === "submission"
          ? contact(payload.data.object.prospect)
          : e.kind === "prospect"
            ? contact(payload.data.object)
            : undefined,
      );
    const command = commandId && (await ctx.db.get("bookingCommands", commandId));
    const staffCreate =
      command?.tenantId === conn.tenantId &&
      command.operation === "create" &&
      command.eventId === e.id &&
      command.providerBookingId === e.booking.id ? command : undefined;
    const contactAnswer = !object.meetingId && !staffCreate && !importUpcoming
      ? await creationContactAnswer(conn, row, e, payload.data.object) : undefined;
    return applySlot(ctx, conn, object, row, { ...e, contactAnswer }, staffCreate, importUpcoming);
  },
});
