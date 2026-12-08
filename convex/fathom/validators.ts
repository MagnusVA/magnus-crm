import { v } from "convex/values";
import { z } from "zod";

/** A meeting's attendance, as the meetings table stores it. */
export const meetingStatus = v.union(
  v.literal("scheduled"),
  v.literal("held"),
  v.literal("canceled"),
  v.literal("no_show"),
);
/** How a recording got its meeting. One list for the table, the views and the writers. */
export const matchMethod = v.union(
  v.literal("time_email"),
  v.literal("time_url"),
  v.literal("time_only"),
  v.literal("speaker_name"),
  // One caller, one open booking at that time, and a name that resembles it.
  v.literal("time_name"),
  v.literal("manual"),
);
/** The methods automation may write. */
export const autoMatchMethod = v.union(
  v.literal("time_email"),
  v.literal("speaker_name"),
  v.literal("time_name"),
);
/** Why a recording is waiting for a person, or was set aside. Enums only: never a name. */
export const deskReason = v.union(
  v.literal("not_one_link"),
  v.literal("no_anchor"),
  v.literal("unidentified_guest"),
  v.literal("guest_gap"),
  v.literal("other_booking"),
  v.literal("no_link"),
  v.literal("several"),
  v.literal("no_transcript"),
  v.literal("recorder_only"),
  v.literal("listed_contact"),
  v.literal("overflow"),
);
/** The rule behind an automatic decision, so its writes can be found and taken back. */
export const autoRule = v.union(
  v.literal("time_name"),
  v.literal("overlap"),
  v.literal("promotion"),
  v.literal("list"),
);
/** The matching rules a tenant has switched on. Unset means off. */
export const fathomRules = v.object({
  overlap: v.optional(v.boolean()),
  timeName: v.optional(v.boolean()),
  nonSalesList: v.optional(v.boolean()),
  changedAt: v.number(),
  changedByUserId: v.optional(v.id("users")),
});
export const nonSalesEntry = v.object({
  kind: v.union(v.literal("email"), v.literal("label")),
  value: v.string(),
});
/** People whose calls are never sales calls, typed by an admin. */
export const fathomNonSales = v.object({
  entries: v.array(nonSalesEntry),
  revision: v.number(),
  changedAt: v.number(),
  changedByUserId: v.id("users"),
});
/** One meeting the evidence names. `leadId`: the person it named, checked again when it is applied. */
export const evidenceLink = v.object({
  meetingId: v.id("meetings"),
  method: autoMatchMethod,
  leadId: v.optional(v.id("leads")),
});
/**
 * What the matcher read from a transcript, for the mutation that applies it.
 * Ids, enums, booleans and numbers only, except `guestEmails` and
 * `guestLabel`, which the mutation checks against the tenant's people and
 * never stores or logs.
 */
export const evidenceProposalFields = {
  links: v.array(evidenceLink),
  suggestions: v.array(v.id("meetings")),
  /** One call with one identified person, by the checks that run with every rule off. */
  whole: v.boolean(),
  /** More than one group of guests, one after another. */
  several: v.boolean(),
  /** Why the recording waits if nothing is written. */
  reason: v.optional(deskReason),
  /**
   * The overlap rule's verdict, for a single link: used instead of `whole`
   * while the overlap rule is on, and always for a `time_name` link. With
   * the bookings in the overlap window as it read them, so the mutation can
   * tell a booking it never saw.
   */
  overlap: v.optional(
    v.object({
      whole: v.boolean(),
      reason: v.optional(deskReason),
      bookings: v.array(v.object({ meetingId: v.id("meetings"), status: meetingStatus })),
    }),
  ),
  /** Every guest who spoke is on the never-a-sales-call list, at this revision. */
  listed: v.optional(v.object({ revision: v.number() })),
  /** The normalized emails of the guests who spoke. Checked, never stored. */
  guestEmails: v.optional(v.array(v.string())),
  /** The `time_name` guest's label, for the lead search. Checked, never stored. */
  guestLabel: v.optional(v.string()),
};
export const evidenceProposal = v.object(evidenceProposalFields);
export const actionItem = v.object({
  description: v.string(),
  assigneeEmail: v.optional(v.string()),
  timestamp: v.optional(v.string()),
});
export const transcriptLine = v.object({
  speaker: v.string(),
  email: v.optional(v.string()),
  timestamp: v.string(),
  text: v.string(),
});
export type TranscriptLine = {
  speaker: string;
  email?: string;
  timestamp: string;
  text: string;
};
export const recordingInput = v.object({
  fathomRecordingId: v.number(),
  recordedByEmail: v.string(),
  recorderDisplayName: v.optional(v.string()),
  url: v.string(),
  shareUrl: v.string(),
  title: v.string(),
  meetingTitle: v.optional(v.string()),
  meetingUrl: v.optional(v.string()),
  scheduledStartAt: v.optional(v.number()),
  scheduledEndAt: v.optional(v.number()),
  recordingStartAt: v.number(),
  recordingEndAt: v.number(),
  inviteeEmails: v.array(v.string()),
  onlyInternal: v.boolean(),
  summaryMarkdown: v.optional(v.string()),
  actionItems: v.array(actionItem),
  transcriptLanguage: v.optional(v.string()),
});

// Payload shapes: https://developers.fathom.ai/api-reference/meetings/list-meetings
// and https://developers.fathom.ai/api-reference/recordings/get-transcript.
const timestamp = z.string().datetime({ offset: true }).transform(Date.parse);
const speaker = z.object({
  display_name: z.string(),
  matched_calendar_invitee_email: z.string().nullish(),
});
const transcript = z.array(
  z.object({ speaker, timestamp: z.string(), text: z.string() }),
);
export const summarySchema = z.object({
  markdown_formatted: z.string().nullish(),
});
export const meetingSchema = z.object({
  recording_id: z.number().int().nonnegative(),
  recorded_by: z.object({ email: z.string(), name: z.string().nullish() }),
  url: z.string().url(),
  share_url: z.string().url(),
  title: z.string(),
  meeting_title: z.string().nullish(),
  meeting_url: z.string().nullish(),
  scheduled_start_time: timestamp.nullish(),
  scheduled_end_time: timestamp.nullish(),
  recording_start_time: timestamp,
  recording_end_time: timestamp,
  calendar_invitees_domains_type: z.enum([
    "only_internal",
    "one_or_more_external",
  ]),
  calendar_invitees: z.array(
    z.object({ email: z.string().nullish(), is_external: z.boolean() }),
  ),
  transcript_language: z.string().nullish(),
  transcript: transcript.nullish(),
  default_summary: summarySchema.nullish(),
  action_items: z
    .array(
      z.object({
        description: z.string(),
        assignee: z.object({ email: z.string().nullish() }).nullish(),
        recording_timestamp: z.string().nullish(),
      }),
    )
    .nullish(),
});
export type FathomMeeting = z.infer<typeof meetingSchema>;
export function parseTranscript(input: unknown): TranscriptLine[] {
  return transcript.parse(input).map((line) => ({
    speaker: line.speaker.display_name,
    ...(line.speaker.matched_calendar_invitee_email
      ? { email: line.speaker.matched_calendar_invitee_email.toLowerCase() }
      : {}),
    timestamp: line.timestamp,
    text: line.text,
  }));
}
export function recordingFields(data: FathomMeeting) {
  return {
    fathomRecordingId: data.recording_id,
    recordedByEmail: data.recorded_by.email.trim().toLowerCase(),
    recorderDisplayName: data.recorded_by.name?.trim() || undefined,
    url: data.url,
    shareUrl: data.share_url,
    title: data.title,
    meetingTitle: data.meeting_title ?? undefined,
    meetingUrl: data.meeting_url ?? undefined,
    scheduledStartAt: data.scheduled_start_time ?? undefined,
    scheduledEndAt: data.scheduled_end_time ?? undefined,
    recordingStartAt: data.recording_start_time,
    recordingEndAt: data.recording_end_time,
    inviteeEmails: data.calendar_invitees.flatMap((i) =>
      i.email ? [i.email.trim().toLowerCase()] : [],
    ),
    // Fathom's own verdict. A call started from a personal Zoom room lists
    // only the closer as an invitee and is still "one_or_more_external", so
    // the invitee list says nothing about who was on it.
    onlyInternal: data.calendar_invitees_domains_type === "only_internal",
    summaryMarkdown: data.default_summary?.markdown_formatted ?? undefined,
    actionItems: (data.action_items ?? []).map((i) => ({
      description: i.description,
      assigneeEmail: i.assignee?.email ?? undefined,
      timestamp: i.recording_timestamp ?? undefined,
    })),
    transcriptLanguage: data.transcript_language ?? undefined,
  };
}
