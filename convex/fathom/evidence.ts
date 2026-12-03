import { isPlaceholderEmail, normalizeEmail } from "../lib/normalization";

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
/** How far a speaker's first line may be from a booking for a partial name or a time suggestion. */
export const NEAR_BOOKING_MS = 30 * 60_000;
/** Fewer words than this is noise ("hello?"), not a person on the call. */
export const REAL_SPEECH_WORDS = 10;
export const MAX_SUGGESTIONS = 8;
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

/**
 * Whether a recording is one call with one booked person, so its whole
 * transcript may be read for that meeting. A silence from the prospect's
 * side longer than `guestGapMs` can hide a second caller.
 */
export function assessWhole(a: {
  links: Pick<EvidenceLink, "anchors" | "method">[];
  speakers: Speaker[];
  turns: TranscriptTurn[];
  staff: Staff;
  otherBookingsInInterval: number;
  guestGapMs?: number;
}): WholeVerdict {
  if (a.links.length !== 1) return { whole: false, reason: "not_one_link" };
  const anchors = new Set(a.links[0].anchors);
  const guest = a.speakers.map((s) => !proven(staffKind(s, a.staff)));
  // Anyone who isn't proven staff or the identified person: even a few words of theirs are someone else's.
  const others = a.speakers.filter((s, at) => guest[at] && s.words > 0 && !anchors.has(at));
  if (anchors.size === 0) {
    // The calendar event named this prospect, so the one guest who spoke (or
    // nobody: a no-show) is them, unless that guest's own email says otherwise.
    // Any other evidence needs a speaker it fits.
    if (a.links[0].method !== "invitee_email") return { whole: false, reason: "no_anchor" };
    if (others.length > 1 || others.some((s) => emailKey(s.email) !== ""))
      return { whole: false, reason: "unidentified_guest" };
  } else if (others.length > 0) return { whole: false, reason: "unidentified_guest" };
  let last: number | undefined;
  for (const turn of [...a.turns].sort((x, y) => x.atMs - y.atMs)) {
    if (!guest[turn.speaker] || turn.words === 0) continue;
    if (last !== undefined && turn.atMs - last >= (a.guestGapMs ?? GUEST_GAP_MS))
      return { whole: false, reason: "guest_gap" };
    last = turn.atMs;
  }
  if (a.otherBookingsInInterval > 0) return { whole: false, reason: "other_booking" };
  return { whole: true };
}
