import type { Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { headerFor, onRecordingUnmatchedForInsights } from "../callInsights/trigger";
import { withdrawOpinions } from "../secondOpinion/trigger";
import { emitDomainEvent } from "../lib/domainEvents";
import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";
import { provenanceMetadata, WEB, type Provenance } from "../lib/outcomeCores";
import { followMergeChain } from "../leads/identityResolution";
import {
  BOOKING_WINDOW_MS,
  MAX_GUEST_EMAILS,
  OVERLAP_BEFORE_MS,
  resembles,
  type DeskReason,
} from "./evidence";
import { onRecordingMatched } from "./matchHooks";
import { decidedByPerson, FATHOM_RULES, HUMAN_DECISION, humanMarksChecked, ruleOn, type FathomRule } from "./rules";
import { isPart, partReady, splitEpoch, splitMode } from "./slices";
import type { autoRule, evidenceProposal } from "./validators";

export { isPart, partReady, sliceServed, splitEpoch } from "./slices";

/**
 * A recording's meetings (docs/plans/fathom-shared-recordings.md).
 *
 * A recording that is one call with one booked person keeps its meeting on
 * its own row, as it always has. Any other recording is a "source": it has no
 * `meetingId`, and each meeting it belongs to gets a "part" row. A part has a
 * transcript only once its range of the source is verified, by the three
 * models agreeing or by a person, so whatever reads a recording by meeting
 * reads one prospect or nothing.
 *
 * Only this file creates, verifies and retires parts.
 */
const TRANSCRIPT_DAYS = 90;
export const MAX_SUGGESTED = 8;
const MAX_REJECTED = 16;
const MAX_JOBS_PER_REVISION = 10;
/** Owner rows read for one email; past this the lookup can't be completed. */
const MAX_OWNER_ROWS = 16;
/** Bookings of the recorder read in one window; past this the check can't be completed. */
const MAX_WINDOW_BOOKINGS = 50;
/** Leads read per name search; past this a different person may be past the page. */
const LEAD_SEARCH = 50;

type AutoMethod = "time_email" | "speaker_name" | "time_name";
type AutoRule = Infer<typeof autoRule>;
type Rules = Record<FathomRule, boolean>;
/**
 * What an action read from a transcript, for `applyEvidence` to check again
 * and write (`validators.ts` `evidenceProposal`). `several` may be left out.
 */
export type EvidenceProposal = Omit<Infer<typeof evidenceProposal>, "several"> & { several?: boolean };


/** The live parts of a source, in the order of their meetings' links. */
export async function partsOf(ctx: QueryCtx | MutationCtx, sourceId: Id<"callRecordings">) {
  // Retired parts keep their source: only the live ones count against the limit.
  const rows = await ctx.db
    .query("callRecordings")
    .withIndex("by_sourceRecordingId_and_matchStatus", (q) =>
      q.eq("sourceRecordingId", sourceId).eq("matchStatus", "matched"),
    )
    .take(200);
  return rows.filter((row) => row.meetingId !== undefined);
}

/** The person a meeting is with now. Evidence about someone else no longer points at it. */
export async function leadOfMeeting(ctx: QueryCtx | MutationCtx, meeting: Doc<"meetings">) {
  const deal = await ctx.db.get("opportunities", meeting.opportunityId);
  return deal && deal.tenantId === meeting.tenantId ? deal.leadId : null;
}

async function occupant(ctx: QueryCtx | MutationCtx, meetingId: Id<"meetings">) {
  return await ctx.db
    .query("callRecordings")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId))
    .first();
}

/** A meeting the recording's closer could have held: theirs, in this tenant. */
async function ownMeeting(
  ctx: QueryCtx | MutationCtx,
  recording: Doc<"callRecordings">,
  meetingId: Id<"meetings">,
) {
  const meeting = await ctx.db.get("meetings", meetingId);
  return meeting &&
    meeting.tenantId === recording.tenantId &&
    meeting.assignedCloserId === recording.recordedByUserId
    ? meeting
    : null;
}

/** The closer's other bookings, of any status, scheduled while the recording ran. */
export async function otherBookingsDuring(
  ctx: QueryCtx | MutationCtx,
  recording: Pick<Doc<"callRecordings">, "tenantId" | "recordedByUserId" | "recordingStartAt" | "recordingEndAt">,
  except: Id<"meetings">[],
): Promise<number> {
  const userId = recording.recordedByUserId;
  if (!userId) return 0;
  const rows = await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt", (q) =>
      q
        .eq("tenantId", recording.tenantId)
        .eq("assignedCloserId", userId)
        .gte("scheduledAt", recording.recordingStartAt)
        .lte("scheduledAt", recording.recordingEndAt),
    )
    .take(20);
  return rows.filter((m) => !except.includes(m._id)).length;
}

async function emitMatched(
  ctx: MutationCtx,
  args: {
    tenantId: Id<"tenants">;
    meetingId: Id<"meetings">;
    recordingId: Id<"callRecordings">;
    actorUserId?: Id<"users">;
    provenance?: Provenance;
  },
) {
  await emitDomainEvent(ctx, {
    tenantId: args.tenantId,
    entityType: "meeting",
    entityId: args.meetingId,
    eventType: "meeting.recording_matched",
    source: "system",
    actorUserId: args.actorUserId,
    metadata: {
      recordingId: args.recordingId,
      ...provenanceMetadata(args.provenance ?? WEB),
    },
  });
}

/** The match event, then the readers that wait for a recording with content. */
export async function recordMatch(
  ctx: MutationCtx,
  args: {
    tenantId: Id<"tenants">;
    meetingId: Id<"meetings">;
    recordingId: Id<"callRecordings">;
    actorUserId?: Id<"users">;
    provenance?: Provenance;
  },
) {
  await emitMatched(ctx, args);
  await onRecordingMatched(ctx, args);
}

async function insertPart(
  ctx: MutationCtx,
  source: Doc<"callRecordings">,
  link: {
    meetingId: Id<"meetings">;
    method: NonNullable<Doc<"callRecordings">["matchMethod"]>;
    matchedByUserId?: Id<"users">;
    matchedAt?: number;
  },
  now: number,
): Promise<Id<"callRecordings">> {
  return await ctx.db.insert("callRecordings", {
    tenantId: source.tenantId,
    recordedByUserId: source.recordedByUserId,
    recordedByEmail: source.recordedByEmail,
    recorderDisplayName: source.recorderDisplayName,
    fathomRecordingId: source.fathomRecordingId,
    // No link to the video: it shows every call in the source.
    url: "",
    shareUrl: "",
    title: source.title,
    recordingStartAt: source.recordingStartAt,
    recordingEndAt: source.recordingEndAt,
    // A part keeps no invitee list: the source's names every prospect.
    inviteeEmails: [],
    meetingId: link.meetingId,
    matchStatus: "matched",
    matchMethod: link.method,
    matchedAt: link.matchedAt ?? now,
    matchedByUserId: link.matchedByUserId,
    sourceRecordingId: source._id,
    createdAt: now,
  });
}

/** Takes a part off its meeting for good: its lines, and everything read from them, go. */
export async function retirePart(ctx: MutationCtx, part: Doc<"callRecordings">, now: number) {
  if (!isPart(part)) throw new Error("Only a part can be retired");
  await onRecordingUnmatchedForInsights(ctx, { recordingId: part._id });
  if (part.meetingId) await withdrawOpinions(ctx, { meetingId: part.meetingId, recordingId: part._id });
  if (part.transcriptStorageId) await ctx.storage.delete(part.transcriptStorageId);
  await ctx.db.patch("callRecordings", part._id, {
    meetingId: undefined,
    matchStatus: "ignored",
    transcriptStorageId: undefined,
    transcriptExpiresAt: undefined,
    transcriptDeletedAt: now,
    slice: undefined,
  });
  // Scheduled here, not through the hook that swallows a failure: this row
  // has no expiry left for a later sweep to find, so if the purge can't be
  // queued the part isn't retired either.
  if (await headerFor(ctx, part._id))
    await ctx.scheduler.runAfter(0, internal.callInsights.maintenance.purgeRecording, { recordingId: part._id });
}


/**
 * Asks for a source's split to be checked: by the three models when that is
 * on, and by a person whenever the models' answer won't be used.
 */
export async function requestSplit(ctx: MutationCtx, sourceId: Id<"callRecordings">, now: number) {
  const source = await ctx.db.get("callRecordings", sourceId);
  if (!source || isPart(source)) return;
  const parts = await partsOf(ctx, sourceId);
  const waiting = parts.filter((part) => !partReady(part));
  if (waiting.length === 0) {
    await ctx.db.patch("callRecordings", sourceId, { reviewState: undefined, reviewReason: undefined });
    return;
  }
  const tenant = await ctx.db.get("tenants", source.tenantId);
  const mode = splitMode(tenant);
  const manualExists = parts.some((part) => part.slice?.verifiedBy === "manual");
  // The models split a recording as a whole: one that already has a checked
  // call and gains another goes to a person.
  const canRun =
    mode !== "manual" &&
    !manualExists &&
    waiting.length === parts.length &&
    source.transcriptStorageId !== undefined;
  const revision = source.partsRevision ?? 0;
  const jobs = canRun
    ? await ctx.db
        .query("fathomSplitJobs")
        .withIndex("by_recordingId_and_partsRevision", (q) =>
          q.eq("recordingId", sourceId).eq("partsRevision", revision),
        )
        .take(MAX_JOBS_PER_REVISION)
    : [];
  // One check per state of the recording, per mode: a trial run doesn't stand in for a real one.
  const mine = jobs.find((job) => job.mode === mode && job.epoch === splitEpoch(tenant));
  const willRun = canRun && !mine && jobs.length < MAX_JOBS_PER_REVISION;
  const pending = willRun || mine?.status === "queued" || mine?.status === "running";
  // Out of review only while a check that will be used is on its way. A check
  // that already ended without an answer keeps the reason it gave.
  if (mode === "auto" && canRun && pending)
    await ctx.db.patch("callRecordings", sourceId, { reviewState: undefined, reviewReason: undefined });
  else if (canRun && mine && source.reviewState === "needs_review" && source.reviewReason !== undefined) {
    // Already waiting for a person, for the reason that check gave.
  } else
    await ctx.db.patch("callRecordings", sourceId, {
      reviewState: "needs_review",
      reviewReason: manualExists ? "manual_split_exists" : "split_needed",
    });
  if (!willRun) return;
  const jobId = await ctx.db.insert("fathomSplitJobs", {
    tenantId: source.tenantId,
    recordingId: sourceId,
    partsRevision: revision,
    epoch: splitEpoch(tenant),
    mode,
    status: "queued",
    attempts: 0,
    votes: [],
    spentMicroUsd: 0,
    createdAt: now,
  });
  await ctx.scheduler.runAfter(0, internal.fathom.split.run, { jobId });
}

/**
 * Whether the recording, or a live part of it, is on a booking of someone
 * other than the closer who recorded it. Only an admin puts a call there, so
 * only an admin takes it off: the recorder's own writes are refused.
 */
export async function onAnothersBooking(ctx: QueryCtx | MutationCtx, row: Doc<"callRecordings">): Promise<boolean> {
  const meetingIds = [row.meetingId, ...(isPart(row) ? [] : (await partsOf(ctx, row._id)).map((part) => part.meetingId))];
  for (const meetingId of meetingIds) {
    const meeting = meetingId ? await ctx.db.get("meetings", meetingId) : null;
    if (meeting && meeting.assignedCloserId !== row.recordedByUserId) return true;
  }
  return false;
}
/** What a closer is told when `onAnothersBooking` refuses their write. */
export const ANOTHERS_BOOKING = "An admin placed a call from this recording on another closer's booking. Ask an admin to change it.";

/** The rules switched on for a tenant now. Writers read them here, in their own transaction. */
export function rulesNow(tenant: Doc<"tenants"> | null): Rules {
  return Object.fromEntries(FATHOM_RULES.map((rule) => [rule, ruleOn(tenant, rule)])) as Rules;
}

/** The recorder's bookings of any status scheduled in [from, to], read up to `limit`. */
async function recorderBookings(
  ctx: QueryCtx | MutationCtx,
  recording: Pick<Doc<"callRecordings">, "tenantId" | "recordedByUserId">,
  from: number,
  to: number,
  limit: number,
) {
  const userId = recording.recordedByUserId;
  if (!userId) return { rows: [], capped: false };
  const rows = await ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_scheduledAt", (q) =>
      q.eq("tenantId", recording.tenantId).eq("assignedCloserId", userId).gte("scheduledAt", from).lte("scheduledAt", to),
    )
    .take(limit + 1);
  return { rows: rows.slice(0, limit), capped: rows.length > limit };
}

/**
 * The people an email belongs to in the tenant, by identifier or by the
 * person's own email, as they are after merges. Unlike identity resolution,
 * which throws, it reports a conflict as owners and a lookup it couldn't
 * finish (too many rows, a broken merge chain) as `capped`.
 */
export async function emailOwners(
  ctx: QueryCtx | MutationCtx,
  tenantId: Id<"tenants">,
  raw: string,
): Promise<{ owners: Id<"leads">[]; capped: boolean }> {
  const email = normalizeEmail(raw);
  if (!email || isPlaceholderEmail(email)) return { owners: [], capped: false };
  const identifiers = await ctx.db
    .query("leadIdentifiers")
    .withIndex("by_tenantId_and_type_and_value", (q) => q.eq("tenantId", tenantId).eq("type", "email").eq("value", email))
    .take(MAX_OWNER_ROWS + 1);
  const direct = await ctx.db
    .query("leads")
    .withIndex("by_tenantId_and_email", (q) => q.eq("tenantId", tenantId).eq("email", email))
    .take(MAX_OWNER_ROWS + 1);
  if (identifiers.length > MAX_OWNER_ROWS || direct.length > MAX_OWNER_ROWS) return { owners: [], capped: true };
  const leads = [...direct];
  for (const identifier of identifiers) {
    const lead = await ctx.db.get("leads", identifier.leadId);
    if (!lead || lead.tenantId !== tenantId) return { owners: [], capped: true };
    leads.push(lead);
  }
  const owners = new Set<Id<"leads">>();
  for (const lead of leads) {
    const current = await followMergeChain(ctx as QueryCtx, lead);
    if (!current) return { owners: [], capped: true };
    owners.add(current._id);
  }
  return { owners: [...owners], capped: false };
}

/** Whether every guest email is nobody's, or `allowed`'s. */
async function guestEmailsHold(
  ctx: QueryCtx | MutationCtx,
  tenantId: Id<"tenants">,
  emails: readonly string[] | undefined,
  allowed: Id<"leads"> | null,
): Promise<"ok" | "conflict" | "capped"> {
  if (!emails || emails.length > MAX_GUEST_EMAILS) return "capped";
  let capped = false;
  for (const email of emails) {
    const found = await emailOwners(ctx, tenantId, email);
    if (found.owners.some((owner) => owner !== allowed)) return "conflict";
    if (found.capped) capped = true;
  }
  return capped ? "capped" : "ok";
}

/**
 * Whether the tenant has a person other than `except` whose full name the
 * label resembles, found by searching for each of `queries`. A search that
 * returns more than it reads is `capped`: the person may be past the page.
 */
export async function leadsNamed(
  ctx: QueryCtx | MutationCtx,
  tenantId: Id<"tenants">,
  queries: readonly string[],
  label: string,
  except: Id<"leads"> | null,
): Promise<"none" | "conflict" | "capped"> {
  let capped = false;
  for (const text of new Set(queries.map((query) => query.trim()).filter(Boolean))) {
    const rows = await ctx.db
      .query("leads")
      .withSearchIndex("search_leads", (q) => q.search("searchText", text).eq("tenantId", tenantId))
      .take(LEAD_SEARCH + 1);
    if (rows.length > LEAD_SEARCH) capped = true;
    for (const lead of rows.slice(0, LEAD_SEARCH)) {
      if (lead.status === "merged" || lead._id === except || !lead.fullName) continue;
      if (resembles(label, lead.fullName)) return "conflict";
    }
  }
  return capped ? "capped" : "none";
}

/**
 * The overlap rule's checks on current rows: the guests' emails are nobody
 * else's, and every booking of the recorder in the overlap window is one the
 * evidence read, with the status it read. Any other booking blocks.
 */
async function overlapHolds(
  ctx: QueryCtx | MutationCtx,
  recording: Doc<"callRecordings">,
  meetingId: Id<"meetings">,
  leadId: Id<"leads"> | null,
  proposal: EvidenceProposal,
): Promise<"ok" | "blocked" | "conflict" | "capped"> {
  if (!proposal.overlap) return "capped";
  const { rows, capped } = await recorderBookings(
    ctx,
    recording,
    recording.recordingStartAt - OVERLAP_BEFORE_MS,
    recording.recordingEndAt,
    MAX_WINDOW_BOOKINGS,
  );
  if (capped) return "capped";
  const emails = await guestEmailsHold(ctx, recording.tenantId, proposal.guestEmails, leadId);
  if (emails !== "ok") return emails;
  const seen = new Map(proposal.overlap.bookings.map((b) => [b.meetingId, b.status]));
  return rows.some((m) => m._id !== meetingId && seen.get(m._id) !== m.status) ? "blocked" : "ok";
}

/**
 * The time-and-name link's checks on current rows (plan PR 4): the meeting
 * may have happened, is the recorder's only one that may have in the booking
 * window, the overlap checks pass, and no other person in the CRM has a name
 * the guest's resembles. Anything less is the confirm list.
 */
async function timeNameHolds(
  ctx: QueryCtx | MutationCtx,
  recording: Doc<"callRecordings">,
  meeting: Doc<"meetings">,
  leadId: Id<"leads">,
  proposal: EvidenceProposal,
): Promise<"ok" | "confirm" | "capped"> {
  const label = proposal.guestLabel;
  if (!proposal.overlap?.whole || label === undefined) return "confirm";
  if (meeting.status !== "scheduled" && meeting.status !== "held") return "confirm";
  const window = await recorderBookings(
    ctx,
    recording,
    recording.recordingStartAt - BOOKING_WINDOW_MS.before,
    recording.recordingStartAt + BOOKING_WINDOW_MS.after,
    MAX_WINDOW_BOOKINGS,
  );
  if (window.capped) return "capped";
  const open = window.rows.filter((m) => m.status === "scheduled" || m.status === "held");
  if (open.length !== 1 || open[0]._id !== meeting._id) return "confirm";
  const overlap = await overlapHolds(ctx, recording, meeting._id, leadId, proposal);
  if (overlap !== "ok") return overlap === "capped" ? "capped" : "confirm";
  const lead = await ctx.db.get("leads", leadId);
  // The names as they are now: a correction since the evidence was read asks a person.
  if (![meeting.leadName, lead?.fullName].some((name) => name && resembles(label, name))) return "confirm";
  const queries = [label, meeting.leadName ?? "", lead?.fullName ?? ""];
  const named = await leadsNamed(ctx, recording.tenantId, queries, label, leadId);
  return named === "none" ? "ok" : named === "capped" ? "capped" : "confirm";
}

/**
 * The never-a-sales-call list's checks on current rows: the list is the one
 * the evidence read, the recorder has no booking that may have happened in
 * the overlap window, and no guest's email belongs to a person in the CRM.
 */
async function listedHolds(
  ctx: QueryCtx | MutationCtx,
  recording: Doc<"callRecordings">,
  proposal: EvidenceProposal,
): Promise<"ok" | "no" | "capped"> {
  const tenant = await ctx.db.get("tenants", recording.tenantId);
  if (!proposal.listed || tenant?.fathomNonSales?.revision !== proposal.listed.revision) return "no";
  const { rows, capped } = await recorderBookings(
    ctx,
    recording,
    recording.recordingStartAt - OVERLAP_BEFORE_MS,
    recording.recordingEndAt,
    MAX_WINDOW_BOOKINGS,
  );
  if (capped) return "capped";
  if (rows.some((m) => m.status === "scheduled" || m.status === "held")) return "no";
  const emails = await guestEmailsHold(ctx, recording.tenantId, proposal.guestEmails, null);
  return emails === "ok" ? "ok" : emails === "capped" ? "capped" : "no";
}

/**
 * Whether a recording of several calls can go back to being one: nobody
 * decided it, no part holds a slice, and its only live part, if any, is a
 * waiting automatic placeholder for this meeting. An unmatched one has no parts.
 */
export async function promotable(
  ctx: QueryCtx | MutationCtx,
  recording: Doc<"callRecordings">,
  meetingId: Id<"meetings">,
): Promise<
  | { ok: true; placeholder: Doc<"callRecordings"> | null }
  | { ok: false; cause: "decided" | "verified_slice" | "other_part" }
> {
  if (decidedByPerson(recording)) return { ok: false, cause: "decided" };
  if (isPart(recording) || recording.scope !== "shared" || recording.meetingId !== undefined)
    return { ok: false, cause: "other_part" };
  const parts = await partsOf(ctx, recording._id);
  if (parts.some((part) => part.slice !== undefined)) return { ok: false, cause: "verified_slice" };
  if (recording.matchStatus === "unmatched")
    return parts.length === 0 ? { ok: true, placeholder: null } : { ok: false, cause: "other_part" };
  if (recording.matchStatus !== "matched" || parts.length !== 1) return { ok: false, cause: "other_part" };
  const [part] = parts;
  const placeholder =
    part.meetingId === meetingId &&
    !partReady(part) &&
    part.matchMethod !== "manual" &&
    part.matchedByUserId === undefined;
  return placeholder ? { ok: true, placeholder: part } : { ok: false, cause: "other_part" };
}

/**
 * A recording of several calls that fresh evidence shows is one call, back
 * to being one (plan PR 6): its placeholder is retired and the recording
 * holds the meeting itself, stamped `promotion`. Withdrawing it puts a
 * waiting placeholder for the same meeting back (`withdraw.ts`). Returns the
 * new revision, or null with nothing written.
 */
export async function revertToSingle(
  ctx: MutationCtx,
  recordingId: Id<"callRecordings">,
  link: { meetingId: Id<"meetings">; method: AutoMethod },
  now: number,
): Promise<number | null> {
  const recording = await ctx.db.get("callRecordings", recordingId);
  // Time and a name never place a recording that once looked like several calls.
  if (!recording || link.method === "time_name") return null;
  const check = await promotable(ctx, recording, link.meetingId);
  if (!check.ok) return null;
  const taken = await occupant(ctx, link.meetingId);
  if (taken && taken._id !== check.placeholder?._id) return null;
  if (!(await ownMeeting(ctx, recording, link.meetingId))) return null;
  if (check.placeholder) await retirePart(ctx, check.placeholder, now);
  const revision = (recording.partsRevision ?? 0) + 1;
  await ctx.db.patch("callRecordings", recordingId, {
    meetingId: link.meetingId,
    matchStatus: "matched",
    // The placeholder's method and time, so taking it back restores the same placeholder.
    matchMethod: check.placeholder?.matchMethod ?? link.method,
    matchedAt: check.placeholder?.matchedAt ?? now,
    scope: "single",
    autoRule: "promotion",
    partsRevision: revision,
    reviewState: undefined,
    reviewReason: undefined,
    deskReason: undefined,
  });
  await recordMatch(ctx, { tenantId: recording.tenantId, meetingId: link.meetingId, recordingId });
  return revision;
}

type Link = EvidenceProposal["links"][number];
/** What applying evidence to a recording would write, decided on current rows without writing. */
export type EvidencePlan =
  | { kind: "untouched"; cause: "decided" | "not_waiting" | "verified_slice" }
  | { kind: "single"; link: Link; stamp?: AutoRule; suggestions?: Id<"meetings">[] }
  | { kind: "promote"; link: Link }
  | { kind: "shared"; links: Link[]; suggestions?: Id<"meetings">[] }
  | { kind: "listed"; suggestions?: Id<"meetings">[] }
  | { kind: "unmatched"; suggestions?: Id<"meetings">[]; severalCalls: boolean; reason: DeskReason };

/**
 * Decides, on current rows, what evidence read in an action may write. Writes
 * nothing, so the re-check's dry run gives the answer a write would. Every
 * rule is checked again here, under `rules` as they are now: a link or
 * verdict from a rule that is off counts as that rule having found nothing,
 * and a check that can't be completed leaves the recording waiting.
 * `promote` is the re-check's: a recording of several calls may go back to one.
 */
export async function planEvidence(
  ctx: QueryCtx | MutationCtx,
  recording: Doc<"callRecordings">,
  proposal: EvidenceProposal,
  opts: { rules: Rules; promote?: boolean },
): Promise<EvidencePlan> {
  if (isPart(recording)) return { kind: "untouched", cause: "not_waiting" };
  if (decidedByPerson(recording)) return { kind: "untouched", cause: "decided" };
  const waitingSplit =
    opts.promote && recording.matchStatus === "matched" && recording.scope === "shared" && recording.meetingId === undefined;
  if (recording.matchStatus !== "unmatched" && !waitingSplit) return { kind: "untouched", cause: "not_waiting" };
  const { rules } = opts;
  const rejected = new Set(recording.rejectedMeetingIds ?? []);
  const sole = proposal.links.length === 1 ? proposal.links[0] : null;
  // A time-and-name link stands alone and only while its rule is on; its meeting is a suggestion already.
  const timeName = sole?.method === "time_name" && rules.timeName ? sole : null;
  const exact = proposal.links.filter((link) => link.method !== "time_name");
  const links: Link[] = [];
  const meetings = new Map<Id<"meetings">, { meeting: Doc<"meetings">; leadId: Id<"leads"> | null }>();
  const suggestions: Id<"meetings">[] = [];
  for (const link of timeName ? [timeName] : exact) {
    if (rejected.has(link.meetingId) || links.some((l) => l.meetingId === link.meetingId)) continue;
    const meeting = await ownMeeting(ctx, recording, link.meetingId);
    if (!meeting) continue;
    // The meeting went to another person since the evidence was read: it names the old one.
    const leadId = await leadOfMeeting(ctx, meeting);
    if (link.leadId !== undefined && leadId !== link.leadId) continue;
    // A meeting holds one recording: evidence for a taken meeting is only a hint.
    // A promotion's own placeholder doesn't count as taking it.
    const taken = await occupant(ctx, link.meetingId);
    if (taken && !(waitingSplit && taken.sourceRecordingId === recording._id)) suggestions.push(link.meetingId);
    else {
      links.push(link);
      meetings.set(link.meetingId, { meeting, leadId });
    }
  }
  for (const meetingId of proposal.suggestions) {
    if (rejected.has(meetingId) || suggestions.includes(meetingId)) continue;
    if (links.some((l) => l.meetingId === meetingId)) continue;
    if (await ownMeeting(ctx, recording, meetingId)) suggestions.push(meetingId);
  }
  const suggestedMeetingIds = suggestions.length ? suggestions.slice(0, MAX_SUGGESTED) : undefined;

  const useOverlap = rules.overlap && proposal.overlap !== undefined && timeName === null;
  const whole = useOverlap ? proposal.overlap!.whole : proposal.whole;
  // Several groups of guests and nobody identified: a person splits it, and
  // attaching it to one meeting never makes the whole of it that meeting's.
  // The same when its evidence named a meeting that is already taken: the
  // recording still isn't known to be one call.
  const severalCalls = (proposal.several ?? false) || (exact.length > 0 && !whole);
  const wait = (reason?: DeskReason, first: Id<"meetings">[] = []): EvidencePlan => {
    const ids = [...first, ...(suggestedMeetingIds ?? []).filter((id) => !first.includes(id))].slice(0, MAX_SUGGESTED);
    return {
      kind: "unmatched",
      suggestions: ids.length ? ids : undefined,
      severalCalls,
      reason: reason ?? proposal.reason ?? (severalCalls ? "several" : "no_link"),
    };
  };

  if (links.length === 0) {
    if (proposal.listed && rules.nonSalesList && recording.matchStatus === "unmatched") {
      const held = await listedHolds(ctx, recording, proposal);
      if (held === "ok") return { kind: "listed", suggestions: suggestedMeetingIds };
      if (held === "capped") return wait("overflow");
    }
    return wait();
  }

  if (timeName) {
    const [link] = links;
    const { meeting, leadId } = meetings.get(link.meetingId)!;
    // Never part of a recording of several calls: only a whole call is placed by time and a name.
    const held =
      recording.scope === "shared" || leadId === null
        ? "confirm"
        : await timeNameHolds(ctx, recording, meeting, leadId, proposal);
    if (held === "ok") return { kind: "single", link, stamp: "time_name", suggestions: suggestedMeetingIds };
    return wait(held === "capped" ? "overflow" : undefined, [link.meetingId]);
  }

  const linkIds = links.map((link) => link.meetingId);
  if (useOverlap && !whole && proposal.overlap!.reason === "overflow") return wait("overflow", linkIds);
  const shared = recording.scope === "shared";
  // Outside the re-check a recording once seen as several calls stays a source, as before the rules.
  if (links.length === 1 && whole && (!shared || opts.promote === true)) {
    const [link] = links;
    let blocked: boolean;
    let stamp: AutoRule | undefined;
    const legacyBlocked = async () => (await otherBookingsDuring(ctx, recording, linkIds)) > 0;
    if (useOverlap) {
      const held = await overlapHolds(ctx, recording, link.meetingId, meetings.get(link.meetingId)!.leadId, proposal);
      if (held === "capped") return wait("overflow", linkIds);
      if (held === "conflict") return wait("not_one_link", linkIds);
      blocked = held === "blocked";
      // The rule allowed what the checks without it would not have.
      if (!blocked && (!proposal.whole || (await legacyBlocked()))) stamp = "overlap";
    } else blocked = await legacyBlocked();
    if (!blocked) {
      if (!shared) return { kind: "single", link, stamp, suggestions: suggestedMeetingIds };
      const check = await promotable(ctx, recording, link.meetingId);
      // With no placeholder to restore it is a plain placement: taken back, nothing stays linked.
      if (check.ok)
        return check.placeholder
          ? { kind: "promote", link }
          : { kind: "single", link, stamp, suggestions: suggestedMeetingIds };
      if (check.cause !== "other_part") return { kind: "untouched", cause: check.cause };
    }
  }
  return { kind: "shared", links, suggestions: suggestedMeetingIds };
}

const sameIds = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((id, at) => id === (b ?? [])[at]);

/** Writes a plan. Returns what it did, and the recording's revision after. */
export async function executePlan(
  ctx: MutationCtx,
  recording: Doc<"callRecordings">,
  plan: EvidencePlan,
  now: number,
): Promise<{ outcome: "single" | "shared" | "unmatched" | "untouched" | "listed" | "promoted"; revision: number }> {
  const recordingId = recording._id;
  const before = recording.partsRevision ?? 0;
  switch (plan.kind) {
    case "untouched":
      return { outcome: "untouched", revision: before };
    case "unmatched": {
      // A replay that stores nothing new leaves the revision, and any open card, alone.
      const changed =
        !sameIds(recording.suggestedMeetingIds, plan.suggestions) ||
        (plan.severalCalls && recording.scope !== "shared") ||
        recording.deskReason !== plan.reason;
      if (!changed) return { outcome: "unmatched", revision: before };
      await ctx.db.patch("callRecordings", recordingId, {
        suggestedMeetingIds: plan.suggestions,
        ...(plan.severalCalls ? { scope: "shared" as const } : {}),
        deskReason: plan.reason,
        partsRevision: before + 1,
      });
      return { outcome: "unmatched", revision: before + 1 };
    }
    case "listed":
      // Kept, set aside under normal retention; withdrawing it puts it back on the desk.
      await ctx.db.patch("callRecordings", recordingId, {
        matchStatus: "ignored",
        deskReason: "listed_contact",
        autoRule: "list",
        suggestedMeetingIds: plan.suggestions,
        partsRevision: before + 1,
      });
      return { outcome: "listed", revision: before + 1 };
    case "single":
      await ctx.db.patch("callRecordings", recordingId, {
        meetingId: plan.link.meetingId,
        matchStatus: "matched",
        matchMethod: plan.link.method,
        matchedAt: now,
        scope: "single",
        suggestedMeetingIds: plan.suggestions,
        deskReason: undefined,
        reviewState: undefined,
        reviewReason: undefined,
        ...(plan.stamp ? { autoRule: plan.stamp } : {}),
        // A person's choice made on the unmatched recording is refused, not applied over this.
        partsRevision: before + 1,
      });
      await recordMatch(ctx, { tenantId: recording.tenantId, meetingId: plan.link.meetingId, recordingId });
      return { outcome: "single", revision: before + 1 };
    case "promote": {
      const revision = await revertToSingle(ctx, recordingId, plan.link, now);
      return revision === null ? { outcome: "untouched", revision: before } : { outcome: "promoted", revision };
    }
    case "shared":
      await ctx.db.patch("callRecordings", recordingId, {
        matchStatus: "matched",
        matchedAt: now,
        scope: "shared",
        partsRevision: before + 1,
        suggestedMeetingIds: plan.suggestions,
        deskReason: undefined,
      });
      for (const link of plan.links) {
        const partId = await insertPart(ctx, recording, link, now);
        // The meeting has a recording from now on; its lines wait for the split.
        await emitMatched(ctx, { tenantId: recording.tenantId, meetingId: link.meetingId, recordingId: partId });
      }
      await requestSplit(ctx, recordingId, now);
      return { outcome: "shared", revision: before + 1 };
  }
}

/**
 * Applies evidence to a stored recording nobody has decided on. One link with
 * a transcript that shows one call matches the recording itself; anything
 * else makes it a source with a part per link. Time-only candidates, an
 * occupied meeting and a meeting a person refused become suggestions. The
 * rules are read here, in this transaction (`planEvidence`).
 */
export async function applyEvidence(
  ctx: MutationCtx,
  recordingId: Id<"callRecordings">,
  proposal: EvidenceProposal,
  now: number,
): Promise<"single" | "shared" | "unmatched" | "untouched" | "listed" | "promoted"> {
  const recording = await ctx.db.get("callRecordings", recordingId);
  if (!recording) return "untouched";
  // A recording someone reopened before the mark existed shows only in its
  // revision (`humanSignals`). Until the backfill has marked those, it waits.
  if (
    recording.matchStatus === "unmatched" &&
    (recording.partsRevision ?? 0) >= 2 &&
    !decidedByPerson(recording) &&
    !(await humanMarksChecked(ctx))
  )
    return "untouched";
  const tenant = await ctx.db.get("tenants", recording.tenantId);
  const plan = await planEvidence(ctx, recording, proposal, { rules: rulesNow(tenant) });
  return (await executePlan(ctx, recording, plan, now)).outcome;
}

export type VerifiedRange = {
  startLine: number;
  endLineExclusive: number;
  startMs: number;
  endMs: number;
  /** Lines inside the range left out of the part: a stray word from someone else. */
  omitLines?: number[];
  storageId: Id<"_storage">;
  lineCount: number;
};

function sliceFields(
  source: Doc<"callRecordings">,
  range: VerifiedRange,
  verified: { by: "consensus" | "manual"; userId?: Id<"users">; epoch?: number },
) {
  return {
    transcriptStorageId: range.storageId,
    transcriptLineCount: range.lineCount,
    transcriptLanguage: source.transcriptLanguage,
    // A part's lines live exactly as long as the source's.
    transcriptExpiresAt:
      source.transcriptExpiresAt ?? source.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000,
    transcriptDeletedAt: undefined,
    // The part's own clock, so duration and attendance are measured on this call.
    recordingStartAt: source.recordingStartAt + range.startMs,
    recordingEndAt: source.recordingStartAt + range.endMs,
    slice: {
      startLine: range.startLine,
      endLineExclusive: range.endLineExclusive,
      startMs: range.startMs,
      endMs: range.endMs,
      ...(range.omitLines?.length ? { omitLines: range.omitLines } : {}),
      verifiedBy: verified.by,
      ...(verified.userId ? { verifiedByUserId: verified.userId } : {}),
      ...(verified.epoch !== undefined ? { epoch: verified.epoch } : {}),
    },
  };
}

/** A source whose transcript is still there to cut from. */
export const readable = (source: Doc<"callRecordings">, now: number) =>
  source.transcriptStorageId !== undefined &&
  source.transcriptDeletedAt === undefined &&
  (source.transcriptExpiresAt ?? source.recordingStartAt + TRANSCRIPT_DAYS * 86_400_000) > now;

const overlaps = (ranges: { startLine: number; endLineExclusive: number }[]) => {
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine);
  return sorted.some(
    (r, i) => r.startLine >= r.endLineExclusive || (i > 0 && r.startLine < sorted[i - 1].endLineExclusive),
  );
};

type ConsensusArgs = {
  sourceId: Id<"callRecordings">;
  expectedRevision: number;
  epoch: number;
  /**
   * `leadId`: the person whose lines the range holds. `emails`: the emails
   * of the speakers who identify that person, checked again here and never
   * stored or logged.
   */
  ranges: (VerifiedRange & { partId: Id<"callRecordings">; leadId: Id<"leads">; emails?: string[] })[];
};

/**
 * Gives waiting parts the ranges the three models agreed on. False, with
 * nothing written, when the source changed since the job read it, a person
 * has split it by hand, or a range is unusable; the caller deletes its files.
 */
export async function installConsensus(ctx: MutationCtx, args: ConsensusArgs, now: number): Promise<boolean> {
  return (await installAgreed(ctx, args, now)) === "installed";
}

/**
 * `installConsensus`, saying why nothing was written. "email_conflict" and
 * "email_capped": an email that identified a range's person now belongs to
 * someone else in the tenant, or that couldn't be checked.
 */
export async function installAgreed(
  ctx: MutationCtx,
  args: ConsensusArgs,
  now: number,
): Promise<"installed" | "stale" | "email_conflict" | "email_capped"> {
  const source = await ctx.db.get("callRecordings", args.sourceId);
  if (!source || isPart(source) || (source.partsRevision ?? 0) !== args.expectedRevision) return "stale";
  // The transcript expired or was removed while the job ran: its copies aren't kept.
  if (!readable(source, now)) return "stale";
  const tenant = await ctx.db.get("tenants", source.tenantId);
  if (splitMode(tenant) !== "auto" || splitEpoch(tenant) !== args.epoch) return "stale";
  const parts = await partsOf(ctx, args.sourceId);
  if (parts.some((part) => part.slice?.verifiedBy === "manual")) return "stale";
  const lineCount = source.transcriptLineCount ?? 0;
  if (overlaps(args.ranges) || args.ranges.some((r) => r.startLine < 0 || r.endLineExclusive > lineCount))
    return "stale";
  const byId = new Map(parts.map((part) => [part._id, part]));
  if (args.ranges.some((r) => !byId.has(r.partId) || partReady(byId.get(r.partId)!))) return "stale";
  // A meeting that moved to another person since the job read it would get the first person's lines.
  for (const range of args.ranges) {
    const meeting = await ctx.db.get("meetings", byId.get(range.partId)!.meetingId!);
    if (!meeting || (await leadOfMeeting(ctx, meeting)) !== range.leadId) return "stale";
  }
  // The whole-recording rules' check, on the emails that justify each range:
  // one that became another person's while the models voted means a person looks.
  for (const range of args.ranges) {
    const held = await guestEmailsHold(ctx, source.tenantId, [...new Set(range.emails ?? [])], range.leadId);
    if (held !== "ok") return held === "conflict" ? "email_conflict" : "email_capped";
  }
  for (const { leadId: _leadId, emails: _emails, partId, ...range } of args.ranges) {
    const part = byId.get(partId)!;
    await ctx.db.patch(
      "callRecordings",
      part._id,
      sliceFields(source, range, { by: "consensus", epoch: args.epoch }),
    );
    await onRecordingMatched(ctx, { meetingId: part.meetingId!, recordingId: part._id });
  }
  await ctx.db.patch("callRecordings", source._id, {
    partsRevision: args.expectedRevision + 1,
  });
  await requestSplit(ctx, source._id, now);
  return "installed";
}

/**
 * A person's split of a source: these parts replace every part it had.
 * Throws nothing and writes nothing when the source changed since the dialog
 * loaded it or a meeting is taken; the caller deletes its files and says why.
 */
export async function replaceParts(
  ctx: MutationCtx,
  args: {
    sourceId: Id<"callRecordings">;
    expectedRevision: number;
    userId: Id<"users">;
    parts: (VerifiedRange & { meetingId: Id<"meetings"> })[];
    provenance?: Provenance;
  },
  now: number,
): Promise<"saved" | "stale" | "meeting_taken" | "invalid"> {
  const source = await ctx.db.get("callRecordings", args.sourceId);
  if (!source || isPart(source)) return "invalid";
  if ((source.partsRevision ?? 0) !== args.expectedRevision) return "stale";
  // Lines of a transcript that expired or was removed while the dialog was open aren't kept.
  if (args.parts.length > 0 && !readable(source, now)) return "invalid";
  const lineCount = source.transcriptLineCount ?? 0;
  const meetingIds = args.parts.map((part) => part.meetingId);
  if (
    overlaps(args.parts) ||
    new Set(meetingIds).size !== meetingIds.length ||
    args.parts.some((r) => r.startLine < 0 || r.endLineExclusive > lineCount)
  )
    return "invalid";
  const old = await partsOf(ctx, args.sourceId);
  for (const meetingId of meetingIds) {
    const taken = await occupant(ctx, meetingId);
    // The meeting's own recording is this one, as a part or as the whole: it stays this one's.
    if (taken && taken._id !== source._id && taken.sourceRecordingId !== source._id) return "meeting_taken";
  }
  for (const part of old) await retirePart(ctx, part, now);
  if (source.meetingId) {
    await onRecordingUnmatchedForInsights(ctx, { recordingId: source._id });
    await withdrawOpinions(ctx, { meetingId: source.meetingId, recordingId: source._id });
  }
  const dropped = [source.meetingId, ...old.map((part) => part.meetingId)].filter(
    (id): id is Id<"meetings"> => id !== undefined && !meetingIds.includes(id),
  );
  await ctx.db.patch("callRecordings", source._id, {
    meetingId: undefined,
    matchStatus: args.parts.length ? "matched" : "unmatched",
    matchMethod: undefined,
    matchedAt: now,
    matchedByUserId: args.userId,
    ...HUMAN_DECISION,
    scope: "shared",
    partsRevision: args.expectedRevision + 1,
    reviewState: undefined,
    reviewReason: undefined,
    suggestedMeetingIds: undefined,
    rejectedMeetingIds: [...new Set([...(source.rejectedMeetingIds ?? []), ...dropped])].slice(-MAX_REJECTED),
  });
  for (const part of args.parts) {
    const partId = await insertPart(
      ctx,
      source,
      { meetingId: part.meetingId, method: "manual", matchedByUserId: args.userId },
      now,
    );
    await ctx.db.patch(
      "callRecordings",
      partId,
      sliceFields(source, part, { by: "manual", userId: args.userId }),
    );
    await recordMatch(ctx, {
      tenantId: source.tenantId,
      meetingId: part.meetingId,
      recordingId: partId,
      actorUserId: args.userId,
      provenance: args.provenance,
    });
  }
  return "saved";
}

/**
 * Turns a recording matched as one call into a source, when its transcript
 * shows a second caller. Its meeting keeps a part; what was read from the
 * whole transcript comes off.
 */
export async function demoteToShared(ctx: MutationCtx, recordingId: Id<"callRecordings">, now: number) {
  const recording = await ctx.db.get("callRecordings", recordingId);
  if (!recording || isPart(recording) || !recording.meetingId || recording.matchStatus !== "matched")
    return false;
  await onRecordingUnmatchedForInsights(ctx, { recordingId });
  await withdrawOpinions(ctx, { meetingId: recording.meetingId, recordingId });
  await insertPart(
    ctx,
    recording,
    {
      meetingId: recording.meetingId,
      method: recording.matchMethod ?? "time_only",
      matchedByUserId: recording.matchedByUserId,
      matchedAt: recording.matchedAt,
    },
    now,
  );
  await ctx.db.patch("callRecordings", recordingId, {
    meetingId: undefined,
    matchMethod: undefined,
    scope: "shared",
    partsRevision: (recording.partsRevision ?? 0) + 1,
  });
  await requestSplit(ctx, recordingId, now);
  return true;
}

/**
 * Adds a meeting to a source as a waiting part: a person says this recording
 * holds that meeting's call, and its start and end still need checking.
 */
export async function addWaitingPart(
  ctx: MutationCtx,
  source: Doc<"callRecordings">,
  link: { meetingId: Id<"meetings">; userId: Id<"users">; provenance?: Provenance },
  now: number,
) {
  const partId = await insertPart(
    ctx,
    source,
    { meetingId: link.meetingId, method: "manual", matchedByUserId: link.userId },
    now,
  );
  await ctx.db.patch("callRecordings", source._id, {
    matchStatus: "matched",
    matchedAt: now,
    ...HUMAN_DECISION,
    scope: "shared",
    partsRevision: (source.partsRevision ?? 0) + 1,
    suggestedMeetingIds: (source.suggestedMeetingIds ?? []).filter((id) => id !== link.meetingId),
  });
  await emitMatched(ctx, {
    tenantId: source.tenantId,
    meetingId: link.meetingId,
    recordingId: partId,
    actorUserId: link.userId,
    provenance: link.provenance,
  });
  await requestSplit(ctx, source._id, now);
}

/**
 * Takes a verified part's lines back and leaves its meeting a fresh waiting
 * part. A new row, so nothing read from the old lines can be shown, reused or
 * mistaken for a reading of the next split.
 */
export async function resetPart(ctx: MutationCtx, part: Doc<"callRecordings">, now: number) {
  const source = part.sourceRecordingId ? await ctx.db.get("callRecordings", part.sourceRecordingId) : null;
  const meetingId = part.meetingId;
  await retirePart(ctx, part, now);
  if (!source || !meetingId) return;
  await insertPart(
    ctx,
    source,
    {
      meetingId,
      method: part.matchMethod ?? "manual",
      matchedByUserId: part.matchedByUserId,
      matchedAt: part.matchedAt,
    },
    now,
  );
}

/** Remembers that a person took this meeting off the recording. */
export function withRejected(recording: Doc<"callRecordings">, meetingId: Id<"meetings">) {
  return [...new Set([...(recording.rejectedMeetingIds ?? []), meetingId])].slice(-MAX_REJECTED);
}
