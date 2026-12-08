import type { Infer } from "convex/values";
import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";
import type { deskReason, meetingStatus, nonSalesEntry } from "./validators";

/**
 * Which meetings a recording belongs to, decided from who spoke and who was
 * invited. Pure: no database, no network, so the same rules run at ingest,
 * in the legacy assessment and in tests (docs/plans/fathom-shared-recordings.md).
 *
 * Evidence is an email, or a speaker name that fits exactly one booked
 * person. Time alone never links a recording; it only suggests a meeting for
 * a person to confirm. Speaker names are read here and never stored.
 */
export const CANDIDATE_BEFORE_MS = 120 * 60_000;
export const CANDIDATE_AFTER_MS = 30 * 60_000;
/** The time-and-name window starts 20 minutes before the recording and ends 10 minutes after its start. */
export const BOOKING_WINDOW_MS = { before: 20 * 60_000, after: 10 * 60_000 } as const;
/** The overlap window starts 20 minutes before the recording and runs through its end. */
export const OVERLAP_BEFORE_MS = BOOKING_WINDOW_MS.before;
/** How far either side of the recording's start the desk looks for manual assignment. */
export const MANUAL_ASSIGNMENT_WINDOW_MS = 3 * 60 * 60_000;
/** A new guest can be the next prospect from five minutes before their booking. */
export const NEXT_PROSPECT_EARLY_MS = 5 * 60_000;
/** How far a speaker's first line may be from a booking for a partial name or a time suggestion. */
export const NEAR_BOOKING_MS = 30 * 60_000;
/** Fewer words than this is noise ("hello?"), not a person on the call. */
export const REAL_SPEECH_WORDS = 10;
export const MAX_SUGGESTIONS = 8;
/** More speaking guests with an email than this, and the writer can't check who owns them all. */
export const MAX_GUEST_EMAILS = 8;
/** The longest silence from the prospect's side inside one call. Real calls reach 5 minutes while the closer presents. */
export const GUEST_GAP_MS = 10 * 60_000;

export type TranscriptTurn = { speaker: number; atMs: number; words: number };
export type Speaker = {
  name: string;
  email?: string;
  firstMs: number;
  lastMs: number;
  words: number;
};
export type Candidate<M extends string = string, L extends string = string> = {
  meetingId: M;
  leadId: L;
  scheduledAt: number;
  status?: Infer<typeof meetingStatus>;
  /** The booking's display name and the person's full name. */
  names: string[];
  /** The person's confirmed email identifiers, normalized. */
  emails: string[];
};
export type Staff = {
  recorderEmail: string;
  /** The recorder's Fathom login when it isn't their Magnus email. */
  recorderOtherEmails?: string[];
  recorderNames: string[];
  /** Active users of the tenant. */
  users: { email: string; name?: string }[];
};
export type LinkMethod = "invitee_email" | "speaker_email" | "speaker_name";
export type EvidenceLink<M extends string = string, L extends string = string> = {
  meetingId: M;
  leadId: L;
  method: LinkMethod;
  /** Indexes into `speakers` of the people identified as this lead. */
  anchors: number[];
};

// Labels Zoom and Fathom give a device or an unnamed guest, and titles people
// put before their name. None of them identifies a person.
const GENERIC = new Set([
  "iphone", "ipad", "android", "galaxy", "samsung", "pixel", "macbook", "laptop", "phone",
  "zoom", "user", "guest", "meeting", "unknown", "speaker", "participant",
  "the", "and", "coach", "personal", "trainer", "fitness", "online", "with",
]);

/** A name as comparable tokens: accents folded, case folded, three letters or more. */
export function nameTokens(name: string | undefined): string[] {
  if (!name) return [];
  const folded = name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
  return [...new Set(folded.match(/\p{L}{3,}/gu) ?? [])].filter((t) => !GENERIC.has(t));
}

function oneEdit(label: string[], booked: string[]): boolean {
  if (Math.abs(label.length - booked.length) > 1) return false;
  const [shorter, longer] = label.length <= booked.length ? [label, booked] : [booked, label];
  const firstDifference = shorter.findIndex((letter, at) => letter !== longer[at]);
  if (firstDifference === -1) return shorter.length < longer.length;
  const next = shorter.length === longer.length ? firstDifference + 1 : firstDifference;
  return shorter.slice(next).every((letter, at) => letter === longer[firstDifference + 1 + at]);
}

function tokensResemble(label: string[], booked: string[]): boolean {
  if (label.length === 0 || booked.length === 0) return false;
  if (label.join("") === booked.join("")) return true;
  if (label.length !== booked.length) return false;
  let edited = false;
  for (const [at, token] of booked.entries()) {
    if (label[at] === token) continue;
    const letters = [...token];
    if (edited || letters.length < 5 || !oneEdit([...label[at]], letters)) return false;
    edited = true;
  }
  return true;
}

/** Compare the full booked name with a label that joins its tokens or has one edit on a token of at least five letters. */
export function resembles(label: string, bookedName: string): boolean {
  const booked = nameTokens(bookedName);
  return booked.length >= 2 && tokensResemble(nameTokens(label), booked);
}

function subsetEither(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const [small, large] = a.length <= b.length ? [a, new Set(b)] : [b, new Set(a)];
  return small.every((t) => large.has(t));
}
/** "full": the same two or more tokens. "partial": one name sits inside the other. */
export function nameRelation(speaker: string, lead: string): "full" | "partial" | null {
  const a = nameTokens(speaker);
  const b = nameTokens(lead);
  if (!subsetEither(a, b)) return null;
  return a.length === b.length && a.length >= 2 ? "full" : "partial";
}

const emailKey = (raw: string | undefined) => (raw ? (normalizeEmail(raw) ?? "") : "");

/**
 * How a speaker is known to be staff. Only "recorder" and "email" are proof:
 * a display name alone can belong to a prospect with the same name, and a
 * speaker whose email is somebody else's is that somebody, whatever the name.
 */
export function staffKind(speaker: Speaker, staff: Staff): "recorder" | "email" | "name" | null {
  const email = emailKey(speaker.email);
  if (email && [staff.recorderEmail, ...(staff.recorderOtherEmails ?? [])].some((e) => emailKey(e) === email))
    return "recorder";
  if (email && staff.users.some((u) => emailKey(u.email) === email)) return "email";
  if (email) return null;
  const lower = speaker.name.trim().toLowerCase();
  if (lower !== "" && staff.recorderNames.some((n) => n.trim().toLowerCase() === lower)) return "recorder";
  const tokens = nameTokens(speaker.name);
  const named = [...staff.recorderNames, ...staff.users.map((u) => u.name)];
  return named.some((n) => subsetEither(tokens, nameTokens(n))) ? "name" : null;
}
const proven = (kind: ReturnType<typeof staffKind>) => kind === "recorder" || kind === "email";

function speakingGuestIndexes(speakers: readonly Speaker[], staff: Staff): number[] {
  return speakers.flatMap((speaker, at) =>
    speaker.words > 0 && !proven(staffKind(speaker, staff)) ? [at] : [],
  );
}

/** The staff list for one recording: its recorder under the login and name Fathom has for them. */
export function staffForRecording(
  staff: Staff,
  recording: { recordedByEmail?: string; recorderDisplayName?: string },
): Staff {
  return {
    ...staff,
    recorderOtherEmails: [
      ...(staff.recorderOtherEmails ?? []),
      ...(recording.recordedByEmail ? [recording.recordedByEmail] : []),
    ],
    recorderNames: [
      ...staff.recorderNames,
      ...(recording.recorderDisplayName ? [recording.recorderDisplayName] : []),
    ],
  };
}

/** Speakers and their turns from transcript lines, in order of first appearance. */
/** Lines with the same key are one speaker: the name without case or outer spaces, and the email. */
export const speakerKey = (line: { speaker: string; email?: string }) =>
  `${line.speaker.trim().toLowerCase()}|${emailKey(line.email)}`;

export function summarizeSpeakers(
  lines: { speaker: string; email?: string; atMs: number; text: string }[],
): { speakers: Speaker[]; turns: TranscriptTurn[] } {
  const speakers: Speaker[] = [];
  const index = new Map<string, number>();
  const turns: TranscriptTurn[] = [];
  for (const line of lines) {
    const key = speakerKey(line);
    let at = index.get(key);
    if (at === undefined) {
      at = speakers.length;
      index.set(key, at);
      speakers.push({
        name: line.speaker,
        ...(line.email ? { email: line.email } : {}),
        firstMs: line.atMs,
        lastMs: line.atMs,
        words: 0,
      });
    }
    const words = line.text.trim() ? line.text.trim().split(/\s+/).length : 0;
    const speaker = speakers[at];
    speaker.firstMs = Math.min(speaker.firstMs, line.atMs);
    speaker.lastMs = Math.max(speaker.lastMs, line.atMs);
    speaker.words += words;
    turns.push({ speaker: at, atMs: line.atMs, words });
  }
  return { speakers, turns };
}

/**
 * True when two or more proven staff spoke and nobody else did. People are
 * counted, not labels: the recorder under two labels is one person, and a
 * transcript with only the recorder is not proof, because Fathom sometimes
 * puts a whole sales call under the recorder's name.
 */
export function isStaffOnly(speakers: Speaker[], staff: Staff): boolean {
  const spoke = speakers.filter((s) => s.words > 0);
  const people = new Set<string>();
  for (const speaker of spoke) {
    const kind = staffKind(speaker, staff);
    // A name alone never drops a call: a prospect can join under the recorder's name.
    if (!proven(kind) || emailKey(speaker.email) === "") return false;
    people.add(kind === "recorder" ? "recorder" : emailKey(speaker.email));
  }
  return people.size >= 2;
}

export type Lead<L extends string = string> = { leadId: L; names: string[]; emails: string[]; scheduledAt: number[] };

/**
 * Who each speaker is, among the people booked around the recording: the
 * lead a speaker's email belongs to, else the one lead their name fits. A
 * first name alone also needs the speaker to start within 30 minutes of one
 * of that person's bookings. A speaker who fits two people identifies neither.
 * Used for matching and again for splitting, over the same set of people.
 */
export function identifySpeakers<L extends string>(a: {
  recordingStartAt: number;
  speakers: Speaker[];
  leads: Lead<L>[];
  staff: Staff;
  staffEmails: Set<string>;
}): ({ leadId: L; by: "speaker_email" | "speaker_name" } | null)[] {
  return a.speakers.map((speaker) => {
    if (speaker.words === 0 || staffKind(speaker, a.staff) !== null) return null;
    const email = emailKey(speaker.email);
    if (email && !isPlaceholderEmail(email) && !a.staffEmails.has(email)) {
      const owners = a.leads.filter((lead) => lead.emails.includes(email));
      // An email is the person however little they said.
      if (owners.length === 1) return { leadId: owners[0].leadId, by: "speaker_email" as const };
      // An email that is nobody's here, or two people's, says this isn't a name to guess from.
      return null;
    }
    // A name is only evidence from someone who really spoke.
    if (speaker.words < REAL_SPEECH_WORDS) return null;
    const named = a.leads.flatMap((lead) => {
      const relations = lead.names.map((name) => nameRelation(speaker.name, name));
      return relations.some(Boolean) ? [{ lead, full: relations.includes("full") }] : [];
    });
    if (named.length !== 1) return null;
    const [{ lead, full }] = named;
    const spokeAt = a.recordingStartAt + speaker.firstMs;
    // A first name alone needs the clock to agree; a full name stands by itself.
    if (!full && !lead.scheduledAt.some((at) => Math.abs(at - spokeAt) <= NEAR_BOOKING_MS)) return null;
    return { leadId: lead.leadId, by: "speaker_name" as const };
  });
}

/** The people behind a set of bookings: one entry per person, with all their bookings' times. */
export function leadsOf<L extends string>(
  candidates: { leadId: L; names: string[]; emails: string[]; scheduledAt: number }[],
): Lead<L>[] {
  const byLead = new Map<L, Lead<L>>();
  for (const c of candidates) {
    const lead = byLead.get(c.leadId) ?? { leadId: c.leadId, names: [], emails: [], scheduledAt: [] };
    lead.names.push(...c.names);
    lead.emails.push(...c.emails);
    lead.scheduledAt.push(c.scheduledAt);
    byLead.set(c.leadId, lead);
  }
  return [...byLead.values()];
}

/**
 * The meetings the evidence supports, and the ones only time suggests.
 * `overflow` means the candidate read was cut short: a name can look unique
 * when its other match fell off the page, so nothing links.
 */
export function matchEvidence<M extends string, L extends string>(a: {
  recordingStartAt: number;
  inviteeEmails: string[];
  speakers: Speaker[];
  candidates: Candidate<M, L>[];
  overflow: boolean;
  staff: Staff;
}): { links: EvidenceLink<M, L>[]; suggestions: M[] } {
  const byLead = new Map<L, Candidate<M, L>[]>();
  for (const c of a.candidates) byLead.set(c.leadId, [...(byLead.get(c.leadId) ?? []), c]);
  const staffEmails = new Set(
    [a.staff.recorderEmail, ...(a.staff.recorderOtherEmails ?? []), ...a.staff.users.map((u) => u.email)]
      .map(emailKey)
      .filter(Boolean),
  );
  const usable = (raw: string | undefined) => {
    const email = emailKey(raw);
    return email && !isPlaceholderEmail(email) && !staffEmails.has(email) ? email : "";
  };
  const leadsWithEmail = (email: string) =>
    [...byLead].filter(([, cs]) => cs.some((c) => c.emails.includes(email))).map(([id]) => id);

  const found = new Map<L, { method: LinkMethod; anchors: number[] }>();
  const rank: Record<LinkMethod, number> = { invitee_email: 3, speaker_email: 2, speaker_name: 1 };
  const add = (leadId: L, method: LinkMethod, anchor?: number) => {
    const entry = found.get(leadId) ?? { method, anchors: [] };
    if (rank[method] > rank[entry.method]) entry.method = method;
    if (anchor !== undefined && !entry.anchors.includes(anchor)) entry.anchors.push(anchor);
    found.set(leadId, entry);
  };

  for (const raw of a.inviteeEmails) {
    const email = usable(raw);
    const leads = email ? leadsWithEmail(email) : [];
    if (leads.length === 1) add(leads[0], "invitee_email");
  }
  identifySpeakers({
    recordingStartAt: a.recordingStartAt,
    speakers: a.speakers,
    leads: leadsOf(a.candidates),
    staff: a.staff,
    staffEmails,
  }).forEach((who, at) => {
    if (who) add(who.leadId, who.by, at);
  });

  const links: EvidenceLink<M, L>[] = [];
  const suggested = new Set<M>();
  for (const [leadId, { method, anchors }] of found) {
    const bookings = byLead.get(leadId) ?? [];
    // The evidence names a person, not which of their bookings this was.
    if (a.overflow || bookings.length !== 1) for (const b of bookings) suggested.add(b.meetingId);
    else links.push({ meetingId: bookings[0].meetingId, leadId, method, anchors });
  }
  const linked = new Set(links.map((l) => l.meetingId));
  const near = (c: Candidate<M, L>) => Math.abs(c.scheduledAt - a.recordingStartAt);
  for (const c of a.candidates)
    if (!linked.has(c.meetingId) && near(c) <= NEAR_BOOKING_MS) suggested.add(c.meetingId);
  const order = new Map(a.candidates.map((c) => [c.meetingId, near(c)]));
  const suggestions = [...suggested]
    .filter((id) => !linked.has(id))
    .sort((x, y) => (order.get(x) ?? 0) - (order.get(y) ?? 0))
    .slice(0, MAX_SUGGESTIONS);
  return { links, suggestions };
}

/**
 * Whether a transcript shows a second caller: a guest who isn't the booked
 * person and spoke outside the time that person was on, or two unknown guests
 * one after the other. Used on recordings matched before this rule existed,
 * where the question is "is there proof of two calls", not "is one proven".
 */
export function hasSecondCaller(a: { anchors: number[]; speakers: Speaker[]; staff: Staff }): boolean {
  const margin = 2 * 60_000;
  const guests = a.speakers.flatMap((s, at) =>
    s.words >= REAL_SPEECH_WORDS && !proven(staffKind(s, a.staff)) ? [{ at, s }] : [],
  );
  const anchors = guests.filter((g) => a.anchors.includes(g.at));
  const others = guests.filter((g) => !a.anchors.includes(g.at));
  if (anchors.length > 0) {
    const first = Math.min(...anchors.map((g) => g.s.firstMs)) - margin;
    const last = Math.max(...anchors.map((g) => g.s.lastMs)) + margin;
    return others.some((g) => g.s.firstMs < first || g.s.lastMs > last);
  }
  // Nobody is identified: the first guest to speak stands in for the booked person.
  const [first, ...rest] = [...others].sort((x, y) => x.s.firstMs - y.s.firstMs);
  return first !== undefined && rest.some((g) => g.s.lastMs > first.s.lastMs + margin);
}

export type WholeVerdict =
  | { whole: true }
  | {
      whole: false;
      reason: "not_one_link" | "no_anchor" | "unidentified_guest" | "guest_gap" | "other_booking";
    };

export type BookingOverlap<M extends string = string> = {
  recordingStartAt: number;
  recordingEndAt: number;
  linkedBooking: Candidate<M>;
  otherBookings: readonly Candidate<M>[];
};

function bookingHasEmail(speaker: Speaker, booking: Pick<Candidate, "emails">): boolean {
  const email = emailKey(speaker.email);
  return email !== "" && !isPlaceholderEmail(email) && booking.emails.includes(email);
}

const mayHaveHappened = (status: Candidate["status"]) => status === "scheduled" || status === "held";

/**
 * Other bookings in the inclusive overlap window that could be on this recording.
 * Pass the recorder's bookings, including canceled and no-show slots. Supply turns
 * if speaker spans include blank lines. Missing status keeps the attendance checks
 * for a booking that could have happened.
 */
export function blockingBookings<M extends string>(a: BookingOverlap<M> & {
  speakers: readonly Speaker[];
  staff: Staff;
  anchors: readonly number[];
  turns?: readonly TranscriptTurn[];
}): M[] {
  const bookings = a.otherBookings.filter((booking) =>
    booking.meetingId !== a.linkedBooking.meetingId &&
    booking.scheduledAt >= a.recordingStartAt - OVERLAP_BEFORE_MS &&
    booking.scheduledAt <= a.recordingEndAt,
  );
  if (bookings.length === 0) return [];

  const spans = new Map<number, { firstMs: number; lastMs: number }>();
  for (const turn of a.turns ?? []) {
    if (turn.words <= 0) continue;
    const span = spans.get(turn.speaker);
    if (span) {
      span.firstMs = Math.min(span.firstMs, turn.atMs);
      span.lastMs = Math.max(span.lastMs, turn.atMs);
    } else {
      spans.set(turn.speaker, { firstMs: turn.atMs, lastMs: turn.atMs });
    }
  }
  const speaking = a.speakers.filter((speaker) => speaker.words > 0);
  const guests = speakingGuestIndexes(a.speakers, a.staff).map((at) => {
    const { firstMs, lastMs } = spans.get(at) ?? a.speakers[at];
    return { at, firstMs, lastMs, words: a.speakers[at].words };
  }).sort((x, y) => x.firstMs - y.firstMs);
  let end: number | undefined;
  let secondGroup = false;
  for (const guest of guests) {
    if (guest.words < REAL_SPEECH_WORDS) continue;
    if (end !== undefined && guest.firstMs > end) {
      secondGroup = true;
      break;
    }
    end = end === undefined ? guest.lastMs : Math.max(end, guest.lastMs);
  }

  return bookings.filter((booking) => {
    if (speaking.some((speaker) =>
      bookingHasEmail(speaker, booking) || booking.names.some((name) => resembles(speaker.name, name)),
    )) return true;
    if (booking.status === "canceled" || booking.status === "no_show") return false;
    return secondGroup || guests.some((guest) =>
      !a.anchors.includes(guest.at) &&
      a.recordingStartAt + guest.firstMs >= booking.scheduledAt - NEXT_PROSPECT_EARLY_MS,
    );
  }).map((booking) => booking.meetingId);
}

/**
 * Speaking guest indexes that lack evidence tying them to the booking. A companion
 * can match a name explicitly listed after "and" or "&", including a single name,
 * or a confirmed email. An invitee-email link can account for a sole guest without
 * an email when the matcher has no speaker anchor.
 */
export function uncoveredGuests(a: {
  speakers: readonly Speaker[];
  staff: Staff;
  anchors: readonly number[];
  linkedBooking: Pick<Candidate, "names" | "emails"> | null;
  inviteeMatched?: boolean;
}): number[] {
  const companions = a.linkedBooking?.names.flatMap((name) =>
    name.split(/\band\b|&/i).slice(1).map(nameTokens),
  ) ?? [];
  const guests = speakingGuestIndexes(a.speakers, a.staff);
  if (
    a.inviteeMatched && a.anchors.length === 0 && guests.length === 1 &&
    emailKey(a.speakers[guests[0]].email) === ""
  )
    return [];

  return guests.filter((at) => {
    const speaker = a.speakers[at];
    if (a.anchors.includes(at) || (a.linkedBooking && bookingHasEmail(speaker, a.linkedBooking))) return false;
    const label = nameTokens(speaker.name);
    return !companions.some((name) => tokensResemble(label, name));
  });
}

/**
 * Whether a recording is one call with one booked person, so its whole
 * transcript may be read for that meeting. A silence from the prospect's
 * side longer than `guestGapMs` can hide a second caller.
 * Pass the overlap context to use positive companion evidence and booking
 * attendance. The legacy count applies when overlap is omitted or false.
 */
export function assessWhole(a: {
  links: { anchors: number[]; method: LinkMethod | "time_name" }[];
  speakers: Speaker[];
  turns: TranscriptTurn[];
  staff: Staff;
  otherBookingsInInterval: number;
  guestGapMs?: number;
}, overlap?: BookingOverlap | false): WholeVerdict {
  if (a.links.length !== 1) return { whole: false, reason: "not_one_link" };
  const link = a.links[0];
  const guest = a.speakers.map((s) => !proven(staffKind(s, a.staff)));
  if (link.anchors.length === 0 && link.method !== "invitee_email") return { whole: false, reason: "no_anchor" };
  if (overlap) {
    if (uncoveredGuests({
      speakers: a.speakers,
      staff: a.staff,
      anchors: link.anchors,
      linkedBooking: overlap.linkedBooking,
      inviteeMatched: link.method === "invitee_email",
    }).length > 0) return { whole: false, reason: "unidentified_guest" };
  } else {
    const anchors = new Set(link.anchors);
    // Even a few words from an unidentified guest keep the whole recording waiting.
    const others = a.speakers.filter((s, at) => guest[at] && s.words > 0 && !anchors.has(at));
    const unknown = anchors.size > 0
      ? others.length > 0
      : others.length > 1 || others.some((s) => emailKey(s.email) !== "");
    if (unknown)
      return { whole: false, reason: "unidentified_guest" };
  }
  let last: number | undefined;
  for (const turn of [...a.turns].sort((x, y) => x.atMs - y.atMs)) {
    if (!guest[turn.speaker] || turn.words === 0) continue;
    if (last !== undefined && turn.atMs - last >= (a.guestGapMs ?? GUEST_GAP_MS))
      return { whole: false, reason: "guest_gap" };
    last = turn.atMs;
  }
  const otherBookings = overlap
    ? blockingBookings({ ...overlap, speakers: a.speakers, staff: a.staff, anchors: link.anchors, turns: a.turns }).length
    : a.otherBookingsInInterval;
  if (otherBookings > 0) return { whole: false, reason: "other_booking" };
  return { whole: true };
}

export type TimeNameMatch<M extends string = string, L extends string = string> =
  | { kind: "link"; meetingId: M; leadId: L; anchor: number }
  | { kind: "confirm"; meetingId: M }
  | null;

/**
 * The time-and-name candidate from the recorder's calendar and transcript.
 * Pass the full candidate set, including bookings outside the narrow window.
 * The matcher needs current statuses for every booking in the window.
 * Before linking, the writer checks occupancy, rejected meetings, tenant-wide
 * email ownership and lead-name conflicts, and runs assessWhole with overlap.
 * `anchor` is the index of the one guest with real speech in `speakers`.
 */
export function timeNameMatch<M extends string, L extends string>(a: {
  recordingStartAt: number;
  speakers: readonly Speaker[];
  candidates: readonly Candidate<M, L>[];
  staff: Staff;
  overflow?: boolean;
}): TimeNameMatch<M, L> {
  if (a.overflow) return null;
  const inWindow = a.candidates.filter((booking) =>
    booking.scheduledAt >= a.recordingStartAt - BOOKING_WINDOW_MS.before &&
    booking.scheduledAt <= a.recordingStartAt + BOOKING_WINDOW_MS.after,
  );
  if (inWindow.some((booking) => booking.status === undefined)) return null;
  const bookings = inWindow.filter((booking) => mayHaveHappened(booking.status));
  if (bookings.length !== 1) return null;
  const [booking] = bookings;
  const guests = speakingGuestIndexes(a.speakers, a.staff).filter((at) => a.speakers[at].words >= REAL_SPEECH_WORDS);
  if (guests.length !== 1) return null;
  const [anchor] = guests;
  const others = a.candidates.filter((candidate) => candidate.leadId !== booking.leadId);
  if (others.some((candidate) => a.speakers.some((speaker) => bookingHasEmail(speaker, candidate)))) return null;
  const label = a.speakers[anchor].name;
  if (!booking.names.some((name) => resembles(label, name))) return { kind: "confirm", meetingId: booking.meetingId };
  if (others.some((candidate) => candidate.names.some((name) => resembles(label, name)))) return null;
  return { kind: "link", meetingId: booking.meetingId, leadId: booking.leadId, anchor };
}

/**
 * A call with listed contacts and nobody else: at least one guest spoke, and
 * every guest who spoke matches a list entry exactly. A team member proven by
 * their own email needs no entry; one known only by a display name does,
 * because a prospect can share a name.
 */
export function listedOnly(a: {
  speakers: readonly Speaker[];
  staff: Staff;
  entries: readonly Infer<typeof nonSalesEntry>[];
}): boolean {
  const guests = a.speakers.filter((speaker) => speaker.words > 0 && !proven(staffKind(speaker, a.staff)));
  const emails = new Set(a.entries.filter((entry) => entry.kind === "email").map((entry) => emailKey(entry.value)));
  // The same shape the list's editor stores: trimmed, inner spaces collapsed, case folded.
  const fold = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();
  const labels = new Set(a.entries.filter((entry) => entry.kind === "label").map((entry) => fold(entry.value)));
  return guests.length > 0 && guests.every((speaker) => {
    const email = emailKey(speaker.email);
    const label = fold(speaker.name);
    return (email !== "" && emails.has(email)) || (label !== "" && labels.has(label));
  });
}

/** Veto a list dismissal when a speaking guest resembles a booked person or CRM lead. */
export function guestResemblesAny(a: {
  speakers: readonly Speaker[];
  staff: Staff;
  names: readonly string[];
}): boolean {
  return a.speakers.some((speaker) =>
    speaker.words > 0 && staffKind(speaker, a.staff) !== "recorder" &&
    a.names.some((name) => resembles(speaker.name, name)),
  );
}

/**
 * The normalized emails of the guests who spoke, for the writer's tenant-wide
 * check of who owns them. Staff proven by email and placeholders are left out.
 */
export function speakingGuestEmails(speakers: readonly Speaker[], staff: Staff): string[] {
  const emails = speakingGuestIndexes(speakers, staff).map((at) => emailKey(speakers[at].email));
  return [...new Set(emails.filter((email) => email !== "" && !isPlaceholderEmail(email)))];
}

/** The labels `guestResemblesAny` compares, for the same check against the tenant's leads. */
export function speakingGuestLabels(speakers: readonly Speaker[], staff: Staff): string[] {
  return [
    ...new Set(
      speakers
        .filter((speaker) => speaker.words > 0 && staffKind(speaker, staff) !== "recorder")
        .map((speaker) => speaker.name.trim())
        .filter(Boolean),
    ),
  ];
}

/** Near-name booking choices for a person to confirm. Pass the desk's eligible bookings and exact anchor indexes. */
export function splitSuggestions<M extends string>(a: {
  speakers: readonly Speaker[];
  staff: Staff;
  linkedAnchors: readonly number[];
  candidates: readonly Candidate<M>[];
}): { speakerIndex: number; meetingId: M }[] {
  return speakingGuestIndexes(a.speakers, a.staff).flatMap((speakerIndex) => {
    if (a.linkedAnchors.includes(speakerIndex)) return [];
    return a.candidates.flatMap((booking) => booking.names.some((name) => resembles(a.speakers[speakerIndex].name, name))
      ? [{ speakerIndex, meetingId: booking.meetingId }]
      : []);
  });
}

export type DeskReason = Infer<typeof deskReason>;

/** The stored reason for a row left waiting. Call after deciding against an automatic write. */
export function waitingReason(a: {
  hasTranscript: boolean;
  speakers: readonly Speaker[];
  staff: Staff;
  overflow: boolean;
  several: boolean;
  linkCount: number;
  whole: WholeVerdict;
}): Exclude<DeskReason, "listed_contact"> {
  if (!a.hasTranscript) return "no_transcript";
  const speaking = a.speakers.filter((speaker) => speaker.words > 0);
  if (speaking.length > 0 && speaking.every((speaker) => staffKind(speaker, a.staff) === "recorder"))
    return "recorder_only";
  if (a.overflow) return "overflow";
  if (a.several) return "several";
  if (a.linkCount === 0 || a.whole.whole) return "no_link";
  return a.whole.reason;
}
