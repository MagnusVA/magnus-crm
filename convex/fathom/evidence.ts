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
 * a display name alone can belong to a prospect with the same name.
 */
export function staffKind(speaker: Speaker, staff: Staff): "recorder" | "email" | "name" | null {
  const email = emailKey(speaker.email);
  const lower = speaker.name.trim().toLowerCase();
  if (
    (email && email === emailKey(staff.recorderEmail)) ||
    staff.recorderNames.some((n) => n.trim().toLowerCase() === lower && lower !== "")
  )
    return "recorder";
  if (email && staff.users.some((u) => emailKey(u.email) === email)) return "email";
  const tokens = nameTokens(speaker.name);
  const named = [...staff.recorderNames, ...staff.users.map((u) => u.name)];
  return named.some((n) => subsetEither(tokens, nameTokens(n))) ? "name" : null;
}
const proven = (kind: ReturnType<typeof staffKind>) => kind === "recorder" || kind === "email";

/** Speakers and their turns from transcript lines, in order of first appearance. */
export function summarizeSpeakers(
  lines: { speaker: string; email?: string; atMs: number; text: string }[],
): { speakers: Speaker[]; turns: TranscriptTurn[] } {
  const speakers: Speaker[] = [];
  const index = new Map<string, number>();
  const turns: TranscriptTurn[] = [];
  for (const line of lines) {
    const key = `${line.speaker.trim().toLowerCase()}|${emailKey(line.email)}`;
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
 * True when two or more proven staff spoke and nobody else did. A transcript
 * with only the recorder is not proof: Fathom sometimes puts a whole sales
 * call under the recorder's name.
 */
export function isStaffOnly(speakers: Speaker[], staff: Staff): boolean {
  const spoke = speakers.filter((s) => s.words > 0);
  return spoke.length >= 2 && spoke.every((s) => proven(staffKind(s, staff)));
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
    [a.staff.recorderEmail, ...a.staff.users.map((u) => u.email)].map(emailKey).filter(Boolean),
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
  a.speakers.forEach((speaker, at) => {
    if (speaker.words < REAL_SPEECH_WORDS || staffKind(speaker, a.staff) !== null) return;
    const email = usable(speaker.email);
    const byEmail = email ? leadsWithEmail(email) : [];
    if (byEmail.length === 1) return add(byEmail[0], "speaker_email", at);
    if (byEmail.length > 1) return;
    const named: { leadId: L; full: boolean }[] = [];
    for (const [leadId, cs] of byLead) {
      const relations = cs.flatMap((c) => c.names.map((n) => nameRelation(speaker.name, n)));
      if (relations.some(Boolean)) named.push({ leadId, full: relations.includes("full") });
    }
    if (named.length !== 1) return;
    const [{ leadId, full }] = named;
    const spokeAt = a.recordingStartAt + speaker.firstMs;
    const nearBooking = (byLead.get(leadId) ?? []).some(
      (c) => Math.abs(c.scheduledAt - spokeAt) <= NEAR_BOOKING_MS,
    );
    // A first name alone needs the clock to agree; a full name stands by itself.
    if (full || nearBooking) add(leadId, "speaker_name", at);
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
  const ordered = [...others].sort((x, y) => x.s.firstMs - y.s.firstMs);
  return ordered.some((g, i) => i > 0 && g.s.firstMs > ordered[i - 1].s.lastMs + margin);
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
  const unidentified = a.speakers.filter(
    (s, at) => guest[at] && s.words >= REAL_SPEECH_WORDS && !anchors.has(at),
  ).length;
  if (anchors.size === 0) {
    // The calendar event named this prospect, so the one guest who spoke (or
    // nobody: a no-show) is them. Any other evidence needs a speaker it fits.
    if (a.links[0].method !== "invitee_email") return { whole: false, reason: "no_anchor" };
    if (unidentified > 1) return { whole: false, reason: "unidentified_guest" };
  } else if (unidentified > 0) return { whole: false, reason: "unidentified_guest" };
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
