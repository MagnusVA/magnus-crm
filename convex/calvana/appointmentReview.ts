import { ConvexError, v, type ObjectType } from "convex/values";
import { normalizeInstagramHandle } from "../../lib/lead-gen/instagram-handle";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { action, internalQuery, type QueryCtx } from "../_generated/server";
import { followMergeChain } from "../leads/identityResolution";
import { getCalvana, requireBookingAdmin, selectedProvider } from "../lib/bookingProvider";
import { mergedLeadIds } from "../lib/mergedLeads";
import { isPlaceholderEmail, normalizeEmail, normalizePhone } from "../lib/normalization";
import { requireIdentity } from "../requireIdentity";
import { sha256Hex } from "../lib/secretBox";
import { open, providerError, request } from "./api";
import { submissionMismatch } from "./bookings";
import { earlierBookingIssue } from "./contactOrder";
import { contactAnswers, contactHold, heldFormMismatch, originalHandleQuestion } from "./contactAnswers";
import { parseCalvanaBooking, parseCalvanaEvent, type CalvanaBooking } from "./events";
import { objectState, originalNeedsReview } from "./inbox";
import { reviewPerson as personReviewReason } from "./inboxQueue";
import { originalInvitations } from "./originalInvitations";
import { outsideInitialWindow } from "./routeHistory";
import { repairContext, snapshotHash } from "./sync";

const item = { id: v.id("calvanaReceipts") };
const changed = () => new ConvexError("This review changed. Close it and open the appointment again.");

export async function current(ctx: QueryCtx, id: Id<"calvanaReceipts">) {
  const { tenant, userId } = await requireBookingAdmin(ctx);
  const row = await ctx.db.get("calvanaReceipts", id);
  const conn = await getCalvana(ctx, tenant._id);
  if (tenant.status !== "active" || !conn || !row || row.state !== "held" || row.protectedDelivery ||
      tenant._id !== row.tenantId || row.workspaceId !== conn.workspaceId ||
      !row.type.startsWith("booking.") || !row.subjectId.startsWith("bkg_")) throw changed();
  return { row, conn, userId, version: tenant.bookingProviderVersion ?? 0, active: selectedProvider(tenant) === "calvana" };
}

export const source = internalQuery({
  args: item,
  handler: (ctx, { id }) => current(ctx, id),
});

type Links = { submission?: Id<"leads">; prospect?: Id<"leads"> };

// Keep the lookup separate from a decision about who owns a booking.
export async function crmMatches(ctx: QueryCtx, tenantId: Id<"tenants">, booking: {
  id: string; prospectId?: string; email?: string; phone?: string; instagram?: string; start?: number;
}, links?: Links) {
  const ids = new Map<Id<"leads">, Set<string>>();
  const add = (id: Id<"leads">, label: string) => {
    const via = ids.get(id) ?? new Set<string>();
    via.add(label);
    ids.set(id, via);
  };
  let partial = false;
  const email = booking.email && normalizeEmail(booking.email);
  const phone = booking.phone && normalizePhone(booking.phone);
  const contact = { email, phone, instagram: booking.instagram };
  for (const type of ["email", "phone", "instagram"] as const) {
    const value = contact[type];
    if (!value || (type === "email" && isPlaceholderEmail(value))) continue;
    const hits = await ctx.db.query("leadIdentifiers").withIndex("by_tenantId_and_type_and_value",
      (q) => q.eq("tenantId", tenantId).eq("type", type).eq("value", value)).take(5);
    if (hits.length === 5) partial = true;
    const label = { email: "Email", phone: "Phone", instagram: "Instagram" }[type];
    for (const hit of hits) add(hit.leadId, label);
    if (type === "email") {
      const legacy = await ctx.db.query("leads").withIndex("by_tenantId_and_email",
        (q) => q.eq("tenantId", tenantId).eq("email", value)).take(5);
      if (legacy.length === 5) partial = true;
      for (const lead of legacy) add(lead._id, label);
    }
  }
  if (booking.prospectId) {
    const previous = await ctx.db.query("meetings").withIndex("by_tenantId_and_calvanaProspectId_and_createdAt",
      (q) => q.eq("tenantId", tenantId).eq("calvanaProspectId", booking.prospectId)).order("desc").first();
    const deal = previous && await ctx.db.get("opportunities", previous.opportunityId);
    if (deal?.tenantId === tenantId) add(deal.leadId, "Same Calvana prospect");
  }
  if (links?.submission) add(links.submission, "Submission link");
  if (links?.prospect) add(links.prospect, "Prospect link");
  const matches = [];
  const seen = new Map<Id<"leads">, string[]>();
  for (const [candidate, reasons] of ids) {
    const lead = await ctx.db.get("leads", candidate);
    if (lead?.tenantId !== tenantId) continue;
    const person = await followMergeChain(ctx, lead);
    if (!person || person.tenantId !== tenantId) continue;
    const known = seen.get(person._id);
    if (known) {
      for (const reason of reasons) if (!known.includes(reason)) known.push(reason);
      continue;
    }
    if (seen.size === 4) {
      partial = true;
      break;
    }
    const leadId = person._id;
    const via = [...reasons];
    seen.set(leadId, via);
    const deals = await ctx.db.query("opportunities").withIndex("by_tenantId_and_leadId_and_createdAt",
      (q) => q.eq("tenantId", tenantId).eq("leadId", leadId)).order("desc").take(6);
    if (deals.length === 6) partial = true;
    const calls = [];
    for (const deal of deals.slice(0, 5)) {
      const at = booking.start;
      const same = at && await ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt",
        (q) => q.eq("opportunityId", deal._id).eq("scheduledAt", at)).first();
      const meeting = same || await ctx.db.query("meetings").withIndex("by_opportunityId_and_scheduledAt",
        (q) => q.eq("opportunityId", deal._id)).order("desc").first();
      if (meeting?.tenantId !== tenantId) continue;
      calls.push({
        id: meeting._id, at: meeting.scheduledAt, status: meeting.status,
        provider: meeting.bookingProvider ?? "calendly",
        linked: meeting.calvanaBookingId === booking.id,
        sameTime: meeting.scheduledAt === at,
      });
    }
    matches.push({ name: person.fullName || person.email || "Existing person", calls, via: links ? via : undefined });
  }
  return { matches, partial };
}

const check = {
  ...item, tenantId: v.id("tenants"), userId: v.id("users"), generation: v.number(), version: v.number(),
  workspaceId: v.string(), eventId: v.string(), reviewedAt: v.optional(v.number()),
  rosterAt: v.optional(v.number()), proposalRosterAt: v.optional(v.number()),
  proposalVersion: v.optional(v.number()), digest: v.optional(v.string()),
  bookingId: v.string(), prospectId: v.optional(v.string()), email: v.optional(v.string()),
  phone: v.optional(v.string()), start: v.optional(v.number()), end: v.optional(v.number()), calendarId: v.optional(v.string()),
  hostId: v.optional(v.string()),
  submissionId: v.optional(v.string()), formId: v.optional(v.string()), instagram: v.optional(v.string()),
  bookedAt: v.optional(v.number()),
  submitted: v.optional(v.object({ email: v.boolean(), phone: v.boolean(), instagram: v.boolean() })),
};

// The submission and the booking advance independently. A booked form
// can be waiting behind an earlier update for the same submission.
async function formHistoryIssues(
  ctx: QueryCtx, conn: Doc<"calvanaConnections">, form: Doc<"calvanaObjects">, args: ObjectType<typeof check>,
): Promise<string[]> {
  const fallback = ["Magnus hasn’t verified the latest form update for this booking."];
  if (form.applied >= form.observed || !args.formId || !args.prospectId) return fallback;
  const typed = (state: "held" | "pending", type: "submission.booked" | "submission.deleted") =>
    ctx.db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_subjectId_and_state_and_type_and_revision", q => q.eq("tenantId", conn.tenantId)
        .eq("subjectId", form.subjectId).eq("state", state).eq("type", type)
        .gt("revision", form.applied).lte("revision", form.observed))
      .first();
  const [held, pending, deleting, heldDeletion] = await Promise.all([
    ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_state_and_revision", q =>
      q.eq("tenantId", conn.tenantId).eq("subjectId", form.subjectId).eq("state", "held")
        .gt("revision", form.applied).lte("revision", form.observed)).first(),
    typed("pending", "submission.booked"), typed("pending", "submission.deleted"), typed("held", "submission.deleted"),
  ]);
  if (!held && !pending && !deleting) {
    const latest = await ctx.db.query("calvanaReceipts").withIndex("by_tenantId_and_subjectId_and_revision", q =>
      q.eq("tenantId", conn.tenantId).eq("subjectId", form.subjectId).eq("revision", form.observed)).first();
    if (latest?.workspaceId === conn.workspaceId && latest.state === "ignored" && latest.reviewedAt !== undefined)
      return ["The latest form update was skipped. Magnus can’t verify these answers."];
    return fallback;
  }
  const retained = async (row: Doc<"calvanaReceipts"> | null) => {
    if (!row?.body || row.workspaceId !== conn.workspaceId || row.baseline || row.fromLog === undefined) return;
    try {
      const event = parseCalvanaEvent(JSON.parse(await open(conn, "event:" + row.eventId, row.body)));
      if (event.kind !== "submission" || event.workspaceId !== conn.workspaceId || event.test ||
          event.subjectId !== form.subjectId || event.revision !== row.revision || event.id !== row.eventId ||
          event.type !== row.type || event.timestamp !== row.occurredAt) return;
      const s = event.submission;
      if (s.deleted) return s;
      if (s.form?.id === args.formId && s.prospectId === args.prospectId &&
          (!s.routedCalendar || s.routedCalendar.id === args.calendarId)) return s;
    } catch {
      // Leave the answers unverified if the original event is unreadable.
    }
  };
  if (deleting || heldDeletion) {
    return (await retained(deleting ?? heldDeletion))?.deleted
      ? ["Magnus is waiting to process a form deletion for this booking."]
      : fallback;
  }
  const [before, next] = await Promise.all([retained(held), retained(pending)]);
  if (!held || !before || held.type === "submission.booked" || before.bookingId ||
      (before.status !== "partial" && before.status !== "completed"))
    return fallback;
  const issues = [held.reason === "phone_match_new_email"
    ? "An earlier form update is on hold because the phone matched a person with a different email."
    : "An earlier form update is on hold in the Booking Inbox."];
  if (pending && pending.revision > held.revision &&
      next?.bookingId === args.bookingId && next.status === "booked")
    issues.push("The booked form is waiting for that earlier update.");
  return issues;
}

async function context(ctx: QueryCtx, args: ObjectType<typeof check>) {
  const { row, conn, userId, version, active } = await current(ctx, args.id);
  if (userId !== args.userId || conn.tenantId !== args.tenantId || conn.generation !== args.generation ||
      version !== args.version || conn.workspaceId !== args.workspaceId || row.eventId !== args.eventId ||
      row.subjectId !== args.bookingId || row.reviewedAt !== args.reviewedAt ||
      conn.rosterAt !== args.rosterAt || row.proposalRosterAt !== args.proposalRosterAt ||
      row.proposal?.setupVersion !== args.proposalVersion) throw changed();
  const mapping = conn.mappings?.calendars.find((c) => c.calendarId === args.calendarId);
  const program = mapping?.programId && await ctx.db.get("tenantPrograms", mapping.programId);
  const obj = await objectState(ctx, conn.tenantId, args.bookingId);
  const linked = obj?.meetingId && await ctx.db.get("meetings", obj.meetingId);
  const existing = linked?.tenantId === conn.tenantId && linked.calvanaBookingId === args.bookingId ? linked : null;
  // A move preserves the assignee. Restoring the same slot re-applies
  // the current host mapping in applySlot, even for the same member.
  const restoreInPlace = existing?.status === "canceled" &&
    (row.type === "booking.restored" || (row.baseline && row.proposal?.status === "scheduled")) &&
    args.start === existing.scheduledAt && args.end === existing.scheduledAt + existing.durationMinutes * 60_000;
  const closerId = existing && !restoreInPlace && existing.calvanaHostId === args.hostId
    ? existing.assignedCloserId
    : conn.mappings?.hosts.find((h) => h.memberId === args.hostId)?.userId;
  const closer = closerId && await ctx.db.get("users", closerId);
  let stale: string | null = null;
  if (row.baseline) {
    const local = await repairContext(ctx, conn, { id: args.bookingId }, obj);
    if (args.digest !== row.snapshotHash) stale = "The invitation changed in Calvana.";
    else if (local.blocked || row.bindingHash !== local.binding ||
        (obj && (obj.driftReceiptId !== row._id || !row.proposal?.requiresOwner)))
      stale = "Magnus has newer records or pending changes for this booking.";
  }
  const submission = args.submissionId ? await objectState(ctx, conn.tenantId, args.submissionId) : null;
  if (submission && submission.workspaceId !== conn.workspaceId) throw changed();
  const invalid = submission && (submission.deleted || submissionMismatch(submission, args));
  let instagram = invalid ? undefined : args.instagram;
  let contactEvidence;
  let links: Links | undefined;
  let prospect: Doc<"calvanaObjects"> | null = null;
  if (args.submitted) {
    if (!contactHold(row) || !row.body || args.digest !== await sha256Hex(row.body)) throw changed();
    prospect = args.prospectId ? await objectState(ctx, conn.tenantId, args.prospectId) : null;
    if (prospect && prospect.workspaceId !== conn.workspaceId) throw changed();
    const issues: string[] = [];
    if (submission?.deleted) issues.push("The original form submission was deleted in Calvana.");
    else if (invalid) issues.push("The saved form and the original booking refer to different records.");
    else if (submission?.spam) issues.push("The form submission is marked as spam.");
    else if (submission && submission.observed !== submission.applied)
      issues.push(...await formHistoryIssues(ctx, conn, submission, args));
    if (prospect?.deleted) issues.push("The Calvana contact was deleted.");
    else if (prospect?.spam) issues.push("The Calvana contact is marked as spam.");
    else if (prospect && prospect.observed !== prospect.applied)
      issues.push("Magnus hasn’t verified the latest Calvana contact update.");
    const unavailable = issues.length > 0;
    const answers = unavailable ? { email: false, phone: false, instagram: false } : { ...args.submitted };
    if (answers.instagram && !await originalHandleQuestion(ctx, conn, args.formId, args.bookedAt)) {
      answers.instagram = false;
      issues.push("Magnus couldn’t verify which Instagram question was selected when this call was booked.");
    }
    if (!answers.instagram) instagram = undefined;
    if (!answers.email && args.email && !unavailable)
      issues.push("The booking has a contact email. The original answers do not verify that it was submitted.");
    if (!unavailable && submission?.leadId && submission.leadId === prospect?.leadId) {
      // A form can inherit the email match and a prospect can inherit the
      // form link. A coincident touch proves neither the source nor identity.
      const { leadId, submittedAt } = submission;
      const person = await ctx.db.get("leads", leadId);
      if (person?.tenantId === conn.tenantId) {
        if (submittedAt !== undefined && args.bookedAt && submittedAt <= args.bookedAt) {
          // A merge moves both links, but the touch keeps its original person.
          const people = await mergedLeadIds(ctx, conn.tenantId, leadId);
          for (const id of people) {
            const touches = await ctx.db.query("domainEvents")
              .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", q =>
                q.eq("tenantId", conn.tenantId).eq("entityType", "lead").eq("entityId", id)
                  .eq("occurredAt", submittedAt)).take(4);
            if (touches.some(e => e.eventType === "lead.calvana_form" && e.source === "pipeline" && e.leadId === id)) {
              issues.push("Magnus recorded form activity for the linked person at this submission time.");
              break;
            }
          }
        }
        issues.push("The form and Calvana contact link to the same person. Both links can come from one answer.");
      }
    } else if (!unavailable && (submission?.leadId || prospect?.leadId))
      issues.push("Check the existing CRM links before deciding who booked this call.");
    const order = await earlierBookingIssue(ctx, conn, row);
    if (order) issues.push(order);
    contactEvidence = { ...answers, issues };
    links = unavailable ? {} : { submission: submission?.leadId, prospect: prospect?.leadId };
  }
  const people = await crmMatches(ctx, conn.tenantId, { ...args, instagram, id: args.bookingId }, links);
  const needsPerson = await originalNeedsReview(ctx, conn, row) || !!(row.baseline && !obj && (row.reason === personReviewReason ||
    (args.start && args.start > Date.now() && people.matches.length &&
      await outsideInitialWindow(ctx, conn, row.occurredAt))));
  if (needsPerson && !active) stale = "This person needs individual review while Calvana is active.";
  else if (stale && !needsPerson)
    stale += " Resolve any pending updates, then use Check booking history for a range that includes this call. Review the latest entry.";
  const canCheckFormHistory = active && !!conn.verifiedAt && !!conn.approvedAt && !conn.error && !obj?.meetingId &&
    await heldFormMismatch(ctx, row);
  const formHistoryStatus = !canCheckFormHistory ? undefined :
    !submission || submission.deleted ? "The original form is no longer available in Magnus." :
    submission.observed !== submission.applied ? "Magnus has not finished processing this form." :
    invalid ? "The saved form still differs from the original invitation." :
    "The saved form shows no conflicting references now. The earlier hold did not record which field differed.";
  const invitations = args.submitted && row.reason === "phone_match_new_email" && active &&
    conn.verifiedAt && conn.approvedAt && !conn.error && !stale && !existing
    ? await originalInvitations(ctx, conn, row, people, obj, invalid ? null : submission, prospect)
    : undefined;
  return {
    canCheckFormHistory, formHistoryStatus, originalInvitations: invitations,
    ...people, contactEvidence, reviewPerson: active && needsPerson,
    rosterAt: conn.rosterAt, proposalRosterAt: row.proposalRosterAt,
    instagram,
    stale, meetingId: existing?._id,
    closer: closer?.tenantId === conn.tenantId ? closer.fullName || closer.email : undefined,
    program: existing ? (existing.bookingProgramMappingStatus === "direct" ? "Direct · unassigned" : existing.bookingProgramName)
      : mapping?.programId === null ? "Direct · unassigned"
      : program?.tenantId === conn.tenantId ? program.name : undefined,
  };
}

export const verify = internalQuery({ args: check, handler: context });

function labels(conn: Awaited<ReturnType<typeof current>>["conn"], b: CalvanaBooking) {
  return {
    name: b.prospect?.name, email: b.prospect?.email, phone: b.prospect?.phone,
    form: b.form?.name || conn.catalog.forms.find((f) => f.id === b.form?.id)?.name,
    calendar: b.calendar?.name || conn.catalog.calendars.find((c) => c.id === b.calendar?.id)?.name,
    host: b.host?.name || conn.catalog.members.find((m) => m.id === b.host?.id)?.name,
    start: b.startAt, end: b.endAt, status: b.status, bookedAt: b.bookedAt,
    attendance: b.attendance, outcome: b.outcome?.status, confirmed: b.confirmation?.confirmed,
  };
}

type Details = ReturnType<typeof labels> & Awaited<ReturnType<typeof context>>;

export const details = action({
  args: item,
  handler: async (ctx, { id }): Promise<Details> => {
    await requireIdentity(ctx);
    const { row, conn, userId, version } = await ctx.runQuery(internal.calvana.appointmentReview.source, { id });
    try {
      let booking: CalvanaBooking;
      let submitted;
      if (row.baseline) {
        booking = parseCalvanaBooking(await request(ctx, conn, "/bookings/" + encodeURIComponent(row.subjectId)));
      } else {
        if (!row.body) throw changed();
        const raw = JSON.parse(await open(conn, "event:" + row.eventId, row.body));
        const event = parseCalvanaEvent(raw);
        if (event.kind !== "booking" || event.workspaceId !== conn.workspaceId ||
            event.id !== row.eventId || event.type !== row.type) throw changed();
        booking = event.booking;
        if (contactHold(row)) {
          if (event.test || event.revision !== row.revision || event.subjectId !== row.subjectId) throw changed();
          submitted = contactAnswers(conn, booking, raw.data.object);
        }
      }
      if (booking.id !== row.subjectId) throw changed();
      const question = conn.mappings?.forms.find((form) => form.formId === booking.form?.id)?.handleQuestion;
      const answer = question && booking.answers?.find((item) => item.id === question);
      const local = await ctx.runQuery(internal.calvana.appointmentReview.verify, {
        id, tenantId: conn.tenantId, userId, version, generation: conn.generation, workspaceId: conn.workspaceId,
        rosterAt: conn.rosterAt, proposalRosterAt: row.proposalRosterAt,
        eventId: row.eventId, reviewedAt: row.reviewedAt, proposalVersion: row.proposal?.setupVersion,
        digest: row.baseline ? await snapshotHash(booking) : submitted && row.body ? await sha256Hex(row.body) : undefined,
        submitted, bookedAt: booking.bookedAt, bookingId: booking.id,
        prospectId: booking.prospect?.id, email: booking.prospect?.email, phone: booking.prospect?.phone,
        calendarId: booking.calendar?.id, hostId: booking.host?.id, start: booking.startAt, end: booking.endAt,
        submissionId: booking.submissionId ?? undefined, formId: booking.form?.id,
        instagram: answer && answer.type === "text" && answer.value.length <= 256
          ? normalizeInstagramHandle(answer.value) : undefined,
      });
      return { ...labels(conn, booking), ...local };
    } catch (error) {
      throw providerError(error);
    }
  },
});
