import {
  GUEST_GAP_MS,
  identifySpeakers,
  REAL_SPEECH_WORDS,
  staffKind,
  type Lead,
  type Speaker,
  type Staff,
  type TranscriptTurn,
} from "./evidence";

/**
 * Where the calls in a shared recording start and end. Pure.
 *
 * Code proposes the places a call could end (a change of guests, a long
 * silence from the guests' side, another booking's start time). The three
 * models only say yes or no to each place, so their answers compare exactly
 * and transcript text can't move a cut anywhere code didn't offer. Code then
 * checks every resulting range: it must hold one identified prospect and
 * nobody else, or a person decides.
 */
export const MAX_CUT_CANDIDATES = 12;
/** A silence from the guests' side this long is offered as a possible cut. */
export const CANDIDATE_GAP_MS = 3 * 60_000;
/** Two candidates closer than this are the same place. */
const SAME_PLACE_MS = 2 * 60_000;

export type CutCandidate = {
  line: number;
  atMs: number;
  reason: "guests_change" | "silence" | "booking";
  /** The last line a guest speaks before the cut and the first after it; -1 when there is none. */
  lastGuestLine: number;
  nextGuestLine: number;
};
export type PartAnchors<P extends string = string> = { part: P; anchors: number[] };
export type PartRange<P extends string = string> = {
  part: P;
  startLine: number;
  endLineExclusive: number;
  startMs: number;
  endMs: number;
  /** Lines inside the range that aren't this call's: a stray word from someone else. Left out of the part. */
  omitLines: number[];
};
export type SplitFailure =
  | "too_many_candidates"
  | "no_anchor"
  | "anchors_overlap"
  | "anchor_spans_cut"
  | "speaker_spans_cut"
  | "unanchored_guest_in_segment"
  | "guest_gap"
  | "two_parts_in_segment";

const proven = (speaker: Speaker, staff: Staff) => {
  const kind = staffKind(speaker, staff);
  return kind === "recorder" || kind === "email";
};
/** Which speakers are guests: anyone not proven to be staff. */
export function guestFlags(speakers: Speaker[], staff: Staff): boolean[] {
  return speakers.map((s) => !proven(s, staff));
}

/**
 * The speakers identified as each part's person, by the same rules matching
 * uses and over everyone booked around the recording: a speaker who could be
 * another booked person identifies nobody.
 */
export function anchorsFor<P extends string, L extends string>(a: {
  recordingStartAt: number;
  speakers: Speaker[];
  staff: Staff;
  parts: { part: P; leadId: L }[];
  leads: Lead<L>[];
}): PartAnchors<P>[] {
  const staffEmails = new Set(
    [a.staff.recorderEmail, ...(a.staff.recorderOtherEmails ?? []), ...a.staff.users.map((u) => u.email)].map(
      (e) => e.trim().toLowerCase(),
    ),
  );
  const who = identifySpeakers({ ...a, staffEmails });
  return a.parts.map((p) => ({
    part: p.part,
    anchors: who.flatMap((w, at) => (w?.leadId === p.leadId ? [at] : [])),
  }));
}

/** The line after the longest pause between `from` and `to` (both line indexes). */
function largestGapLine(turns: TranscriptTurn[], from: number, to: number): number {
  let best = to;
  let gap = -1;
  for (let line = from + 1; line <= to; line++) {
    const pause = turns[line].atMs - turns[line - 1].atMs;
    if (pause > gap) {
      gap = pause;
      best = line;
    }
  }
  return best;
}

/**
 * The places a call could end, as "cut before this line", in line order.
 * Null when there are more than a person or three models can judge.
 */
export function cutCandidates(a: {
  turns: TranscriptTurn[];
  guest: boolean[];
  /** Other bookings' start times as offsets from the recording's start. */
  bookingOffsetsMs: number[];
}): CutCandidate[] | null {
  const guestLines = a.turns.flatMap((turn, line) =>
    a.guest[turn.speaker] && turn.words > 0 ? [line] : [],
  );
  const found: Omit<CutCandidate, "lastGuestLine" | "nextGuestLine">[] = [];
  // Speakers whose spans overlap are one group; a new group may be a new call.
  const span = new Map<number, { first: number; last: number }>();
  for (const line of guestLines) {
    const s = a.turns[line].speaker;
    const entry = span.get(s);
    if (entry) entry.last = line;
    else span.set(s, { first: line, last: line });
  }
  const groups: { first: number; last: number }[] = [];
  for (const s of [...span.values()].sort((x, y) => x.first - y.first)) {
    const current = groups[groups.length - 1];
    if (current && s.first <= current.last) current.last = Math.max(current.last, s.last);
    else groups.push({ ...s });
  }
  for (let g = 1; g < groups.length; g++) {
    const line = largestGapLine(a.turns, groups[g - 1].last, groups[g].first);
    found.push({ line, atMs: a.turns[line].atMs, reason: "guests_change" });
  }
  for (let i = 1; i < guestLines.length; i++) {
    const from = guestLines[i - 1];
    const to = guestLines[i];
    if (a.turns[to].atMs - a.turns[from].atMs < CANDIDATE_GAP_MS) continue;
    const line = largestGapLine(a.turns, from, to);
    found.push({ line, atMs: a.turns[line].atMs, reason: "silence" });
  }
  for (const offset of a.bookingOffsetsMs) {
    const line = a.turns.findIndex((turn) => turn.atMs >= offset);
    if (line > 0) found.push({ line, atMs: a.turns[line].atMs, reason: "booking" });
  }
  // One candidate per place: a change of guests beats a silence beats a booking time.
  const rank = { guests_change: 0, silence: 1, booking: 2 };
  const kept: typeof found = [];
  // Two cuts with no guest speech between them split the guests the same way: they are one place.
  const samePlace = (x: number, y: number) =>
    !guestLines.some((line) => line >= Math.min(x, y) && line < Math.max(x, y));
  for (const candidate of found.sort((x, y) => rank[x.reason] - rank[y.reason] || x.line - y.line))
    if (
      !kept.some(
        (k) =>
          k.line === candidate.line ||
          Math.abs(k.atMs - candidate.atMs) < SAME_PLACE_MS ||
          samePlace(k.line, candidate.line),
      )
    )
      kept.push(candidate);
  if (kept.length > MAX_CUT_CANDIDATES) return null;
  return kept
    .sort((x, y) => x.line - y.line)
    .map((c) => ({
      ...c,
      lastGuestLine: guestLines.filter((line) => line < c.line).pop() ?? -1,
      nextGuestLine: guestLines.find((line) => line >= c.line) ?? -1,
    }));
}

/** The segments that the chosen cuts make of `lineCount` lines. */
export function segmentsFrom(cutLines: number[], lineCount: number) {
  const cuts = [...new Set(cutLines)].filter((l) => l > 0 && l < lineCount).sort((x, y) => x - y);
  const bounds = [0, ...cuts, lineCount];
  return bounds.slice(1).map((end, i) => ({ startLine: bounds[i], endLineExclusive: end }));
}

/** How many segments hold real speech from a guest: what the count question asks. */
export function guestSegmentCount(
  segments: { startLine: number; endLineExclusive: number }[],
  turns: TranscriptTurn[],
  guest: boolean[],
): number {
  return segments.filter((seg) => {
    let words = 0;
    for (let line = seg.startLine; line < seg.endLineExclusive; line++)
      if (guest[turns[line].speaker]) words += turns[line].words;
    return words >= REAL_SPEECH_WORDS;
  }).length;
}

/**
 * The range each part may read, given the cuts the voters agreed on, or why
 * no range can be trusted. A part's range runs from its person's first line
 * to their last: what the closer says alone between two calls belongs to
 * neither.
 */
export function rangesFor<P extends string>(a: {
  cutLines: number[];
  parts: PartAnchors<P>[];
  turns: TranscriptTurn[];
  guest: boolean[];
  durationMs: number;
}): { ok: true; ranges: PartRange<P>[] } | { ok: false; reason: SplitFailure } {
  const segments = segmentsFrom(a.cutLines, a.turns.length);
  const segmentOf = (line: number) =>
    segments.findIndex((seg) => line >= seg.startLine && line < seg.endLineExclusive);
  const linesOf = new Map<number, number[]>();
  a.turns.forEach((turn, line) => {
    if (turn.words === 0) return;
    const lines = linesOf.get(turn.speaker);
    if (lines) lines.push(line);
    else linesOf.set(turn.speaker, [line]);
  });
  const wordsOf = (speaker: number) =>
    (linesOf.get(speaker) ?? []).reduce((n, line) => n + a.turns[line].words, 0);
  const anchorOwner = new Map<number, P>();
  for (const part of a.parts)
    for (const anchor of part.anchors) {
      if (anchorOwner.has(anchor)) return { ok: false, reason: "anchors_overlap" };
      anchorOwner.set(anchor, part.part);
    }

  const taken = new Set<number>();
  const ranges: PartRange<P>[] = [];
  for (const part of a.parts) {
    const lines = part.anchors.flatMap((anchor) => linesOf.get(anchor) ?? []).sort((x, y) => x - y);
    if (lines.length === 0) return { ok: false, reason: "no_anchor" };
    const segment = segmentOf(lines[0]);
    if (lines.some((line) => segmentOf(line) !== segment)) return { ok: false, reason: "anchor_spans_cut" };
    if (taken.has(segment)) return { ok: false, reason: "two_parts_in_segment" };
    taken.add(segment);
    const { startLine, endLineExclusive } = segments[segment];
    let lastGuestAt: number | undefined;
    const omitLines: number[] = [];
    for (let line = startLine; line < endLineExclusive; line++) {
      const turn = a.turns[line];
      if (!a.guest[turn.speaker] || turn.words === 0) continue;
      if (anchorOwner.get(turn.speaker) !== part.part) {
        // Someone else spoke here. A person with real speech stops the split;
        // a few stray words are left out of this part: they aren't this prospect's.
        if (wordsOf(turn.speaker) >= REAL_SPEECH_WORDS)
          return { ok: false, reason: "unanchored_guest_in_segment" };
        omitLines.push(line);
        continue;
      }
      if (lastGuestAt !== undefined && turn.atMs - lastGuestAt >= GUEST_GAP_MS)
        return { ok: false, reason: "guest_gap" };
      lastGuestAt = turn.atMs;
    }
    const first = lines[0];
    const end = lines[lines.length - 1] + 1;
    ranges.push({
      part: part.part,
      startLine: first,
      endLineExclusive: end,
      startMs: a.turns[first].atMs,
      endMs: end < a.turns.length ? a.turns[end].atMs : Math.max(a.durationMs, a.turns[end - 1].atMs),
      omitLines: omitLines.filter((line) => line >= first && line < end),
    });
  }
  // A guest with real speech on both sides of a cut makes every range next to it doubtful.
  for (const [speaker, lines] of linesOf) {
    if (!a.guest[speaker] || wordsOf(speaker) < REAL_SPEECH_WORDS) continue;
    if (new Set(lines.map(segmentOf)).size > 1) return { ok: false, reason: "speaker_spans_cut" };
  }
  return { ok: true, ranges: ranges.sort((x, y) => x.startLine - y.startLine) };
}

export type Vote = { boundaries: number[]; missedBoundaryLine?: number };
export type JevVote = {
  /** Per candidate index: the answer and how sure. */
  answers: { boundary: boolean; probability: number }[];
  count: number;
};
/** How sure Jev must be for its disagreement on one place to stop a split. */
export const JEV_MIN_PROBABILITY = 0.85;

/** How long after a newcomer's first line a voter may place "where their conversation starts". */
export const LATE_BOUNDARY_MS = 5 * 60_000;

/**
 * A voter may name the line where the new person's conversation gets going
 * instead of saying yes to the place just before it: someone who joins,
 * waits, and is greeted a minute later. When that line comes within five
 * minutes of the newcomer's first line and everyone who speaks in between
 * first spoke after the place, the people on each side are the same either
 * way, so the line means "yes" to that place. A line further on is a
 * boundary code didn't offer, and stays one.
 */
export function normalizeVote(vote: Vote, candidates: CutCandidate[], turns: TranscriptTurn[], guest: boolean[]): Vote {
  const missed = vote.missedBoundaryLine ?? -1;
  if (missed < 0 || missed >= turns.length) return vote;
  const firstLine = new Map<number, number>();
  turns.forEach((turn, line) => {
    if (guest[turn.speaker] && turn.words > 0 && !firstLine.has(turn.speaker)) firstLine.set(turn.speaker, line);
  });
  // The nearest place before the line, with only newly arrived guests in between.
  for (let i = candidates.length - 1; i >= 0; i--) {
    const cut = candidates[i].line;
    if (cut > missed) continue;
    let onlyNewcomers = true;
    for (let line = cut; line < missed && onlyNewcomers; line++) {
      const turn = turns[line];
      if (guest[turn.speaker] && turn.words > 0 && (firstLine.get(turn.speaker) ?? 0) < cut) onlyNewcomers = false;
    }
    const next = candidates[i].nextGuestLine;
    const late = next >= 0 && turns[missed].atMs - turns[next].atMs <= LATE_BOUNDARY_MS;
    if (!onlyNewcomers || !late) return vote;
    return { boundaries: [...new Set([...vote.boundaries, i])], missedBoundaryLine: -1 };
  }
  return vote;
}

/**
 * The cuts the three voters agree on, or null. GPT and Claude must give the
 * same set and report no change of people code failed to offer. Jev must
 * count the same number of conversations and must not contradict any place
 * it is sure about; a place Jev is unsure of doesn't count against two
 * voters who agree.
 */
export function agreedCuts(a: {
  candidates: CutCandidate[];
  gpt: Vote;
  claude: Vote;
  jev: JevVote;
  turns: TranscriptTurn[];
  guest: boolean[];
}): number[] | null {
  const key = (vote: Vote) => [...new Set(vote.boundaries)].sort((x, y) => x - y).join(",");
  const inRange = (vote: Vote) => vote.boundaries.every((i) => i >= 0 && i < a.candidates.length);
  const gpt = normalizeVote(a.gpt, a.candidates, a.turns, a.guest);
  const claude = normalizeVote(a.claude, a.candidates, a.turns, a.guest);
  if (!inRange(gpt) || !inRange(claude) || key(gpt) !== key(claude)) return null;
  // A change of people the voter saw somewhere code offered no place.
  if ((gpt.missedBoundaryLine ?? -1) >= 0 || (claude.missedBoundaryLine ?? -1) >= 0) return null;
  if (a.jev.answers.length !== a.candidates.length) return null;
  const yes = new Set(gpt.boundaries);
  for (let i = 0; i < a.candidates.length; i++) {
    const answer = a.jev.answers[i];
    if (answer.boundary !== yes.has(i) && answer.probability >= JEV_MIN_PROBABILITY) return null;
  }
  const cutLines = [...yes].map((i) => a.candidates[i].line);
  const expected = Math.min(4, Math.max(1, guestSegmentCount(segmentsFrom(cutLines, a.turns.length), a.turns, a.guest)));
  return a.jev.count === expected ? cutLines.sort((x, y) => x - y) : null;
}
