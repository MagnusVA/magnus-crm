import type { FunctionReturnType } from "convex/server";
// Relative, not "@/": the Convex side imports this file too.
import type { api } from "../convex/_generated/api";
import {
  blockingBookings,
  MANUAL_ASSIGNMENT_WINDOW_MS,
  uncoveredGuests,
  type Candidate,
  type Speaker,
  type Staff,
  type TranscriptTurn,
} from "../convex/fathom/evidence";

// What the Recordings desk offers for one recording. Pure, so the rules that
// decide when a single press is safe are tested on their own.

export type DeskEvidence = FunctionReturnType<typeof api.fathom.desk.evidence>;
export type DeskRow = FunctionReturnType<typeof api.fathom.desk.list>["page"][number];
export type DeskGroup = DeskRow["group"];
export type Choice = DeskEvidence["choices"][number];
export type SplitHint = DeskEvidence["splitHints"][number];

export type NextAction =
  /** Every call's times are agreed, its person speaks in it, and nobody else is on the recording. */
  | { kind: "save_split" }
  /** The calls are agreed, but others spoke outside them, or were booked while it ran. */
  | { kind: "add_call" }
  /** A guest on no call has a name like someone booked while it ran: add that booking as a call. */
  | { kind: "add_suggested"; hint: SplitHint }
  | { kind: "set_times" }
  /** One nearby, free booking has the caller's name. */
  | { kind: "assign"; meeting: Choice }
  /** The recorder had exactly one booking at that time: a person looks at both sides and confirms. */
  | { kind: "confirm"; meeting: Choice }
  /** Magnus put the whole recording on a meeting alone: take it back. */
  | { kind: "withdraw" }
  /** Nothing is sure enough to offer: the person finds the meeting. */
  | { kind: "find" };

/** Neither canceled nor missed. */
const mayHaveHappened = (meeting: Pick<Choice, "status">) =>
  meeting.status === "held" || meeting.status === "scheduled";

/** The booking the confirm list shows, as a choice the card can press. */
export function confirmChoice(confirm: NonNullable<DeskEvidence["confirm"]>): Choice {
  return {
    meetingId: confirm.meetingId,
    label: confirm.label,
    scheduledAt: confirm.scheduledAt,
    status: confirm.status,
    leadId: confirm.leadId,
    taken: confirm.conflicts.includes("taken"),
    likeness: null,
    severalCalls: confirm.conflicts.includes("several"),
    secondGuest: confirm.secondGuest,
  };
}

/** Conflicts that make a one-press confirm wrong: a person picks from the list instead. */
const BLOCKING = new Set<NonNullable<DeskEvidence["confirm"]>["conflicts"][number]>(["taken", "refused"]);

/** The one thing the card's main button does. Every card has one. */
export function nextAction(evidence: DeskEvidence, row: Pick<DeskRow, "recordedAt" | "withdraw">): NextAction {
  const { calls, unclaimed, booked, choices } = evidence;
  // Times can't be set or saved once the transcript is gone.
  const readable = evidence.transcript === "ready";
  if (row.withdraw) return { kind: "withdraw" };
  if (calls.length > 0) {
    if (!readable) return { kind: "find" };
    if (evidence.splitHints.length > 0) return { kind: "add_suggested", hint: evidence.splitHints[0] };
    if (!calls.every((call) => call.agreed && call.identified)) return { kind: "set_times" };
    return { kind: unclaimed.length || booked.length ? "add_call" : "save_split" };
  }
  // Their bookings around that time. Counted before asking which is free: when
  // one person has two and one has a recording, the other isn't the answer.
  const theirs = choices.filter(
    (meeting) =>
      meeting.likeness === "same" &&
      mayHaveHappened(meeting) &&
      Math.abs(meeting.scheduledAt - row.recordedAt) <= MANUAL_ASSIGNMENT_WINDOW_MS,
  );
  if (theirs.length === 1 && !theirs[0].taken && !theirs[0].severalCalls) return { kind: "assign", meeting: theirs[0] };
  if (evidence.confirm && !evidence.shared && !evidence.confirm.conflicts.some((c) => BLOCKING.has(c)))
    return { kind: "confirm", meeting: confirmChoice(evidence.confirm) };
  return readable && evidence.shared ? { kind: "set_times" } : { kind: "find" };
}

const GROUP_ORDER: DeskGroup[] = ["check_link", "save_split", "set_times", "confirm_meeting", "find_meeting"];

/** By what to press, then the oldest first: its transcript goes first. One with none left has no hurry. */
export function deskOrder(a: DeskRow, b: DeskRow): number {
  return (
    GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) ||
    Number(a.transcriptUntil === undefined) - Number(b.transcriptUntil === undefined) ||
    a.recordedAt - b.recordedAt
  );
}

/** "Dana", "Dana and Rui", "Dana and 2 others": who spoke, for a row's name. `more`: people past `names`. */
export function peopleText(names: readonly string[], more = 0): string {
  const total = names.length + more;
  if (total > 2) return `${names[0]} and ${total - 1} others`;
  return names.join(" and ");
}

/**
 * The rows "Later" hides. Kept per tenant and user in the browser, for rows
 * still waiting: an id the queue no longer has is dropped on the next write.
 */
export function laterKey(viewerKey: string) {
  return `magnus.recordings-desk.later:${viewerKey}`;
}
export function parseLater(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").slice(0, 500) : [];
  } catch {
    return [];
  }
}

const DAY_MS = 86_400_000;
/** Whole days until the transcript is deleted, when that is within a week. */
export function daysLeft(row: Pick<DeskRow, "transcriptUntil">, now: number): number | null {
  if (row.transcriptUntil === undefined) return null;
  const days = Math.max(0, Math.floor((row.transcriptUntil - now) / DAY_MS));
  return days < 7 ? days : null;
}

/** 2530000 → "42:10", 3730000 → "1:02:10". */
export function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${minutes}:${pad(seconds % 60)}`;
}

/** "4 min after it started", "12 min before", "2 h before": a booking against the recording's start. */
export function bookingGap(scheduledAt: number, recordedAt: number): string {
  const minutes = Math.round((scheduledAt - recordedAt) / 60_000);
  if (minutes === 0) return "same time";
  const size = Math.abs(minutes);
  const words = size < 60 ? `${size} min` : size < 24 * 60 ? `${Math.round(size / 60)} h` : `${Math.round(size / 1440)} d`;
  return `${words} ${minutes > 0 ? "later" : "earlier"}`;
}

/**
 * Whether a recording may hold more than one call with the booked person, so
 * putting all of it on their meeting needs a person to say so.
 *
 * With the tenant's `overlap` rule on and a booking of the recorder's to test,
 * this is the matcher's rule: a guest not covered by positive evidence (their
 * own name or email, or a second name on the booking), or another booking
 * `blockingBookings` keeps. When nobody is identified as the booked person,
 * the guest who spoke most stands for them: that is what the person confirms. `secondGuest` says the first was the reason, so the
 * card asks "One call with several people?".
 *
 * Otherwise it is the desk's older count: another guest, a guest who is
 * somebody else booked around then, or someone booked while it ran.
 */
export function severalOnRecording<M extends string, L extends string>(a: {
  overlap: boolean;
  shared: boolean;
  recordingStartAt: number;
  recordingEndAt: number;
  speakers: readonly Speaker[];
  turns: readonly TranscriptTurn[];
  staff: Staff;
  /** Guests who really spoke, by index into `speakers`. */
  guests: readonly number[];
  /** The speakers identified as each person booked around the recording. */
  anchorsByLead: ReadonlyMap<L, readonly number[]>;
  /** The booking it would go on, when it is one of the recorder's around then. */
  linked: (Candidate<M, L> & { leadId: L }) | null;
  /** The recorder's other bookings around then, with their statuses, that have no recording. */
  others: readonly Candidate<M, L>[];
  /** Booked while it ran, not canceled or missed, and without a recording. */
  booked: readonly { leadId: L; scheduledAt: number }[];
}): { several: boolean; secondGuest: boolean } {
  if (a.shared) return { several: true, secondGuest: false };
  if (a.overlap && a.linked) {
    const linked = a.linked;
    const known = a.anchorsByLead.get(linked.leadId) ?? [];
    // Nobody is identified as the booked person: the person deciding says the
    // caller who spoke most is them. Anyone else still needs evidence.
    const loudest = [...a.guests].sort((x, y) => a.speakers[y].words - a.speakers[x].words)[0];
    const anchors = known.length || loudest === undefined ? known : [loudest];
    if (uncoveredGuests({ speakers: a.speakers, staff: a.staff, anchors, linkedBooking: linked }).length > 0)
      return { several: true, secondGuest: true };
    const blocking = blockingBookings({
      recordingStartAt: a.recordingStartAt,
      recordingEndAt: a.recordingEndAt,
      linkedBooking: linked,
      // The same person booked twice is still one person.
      otherBookings: a.others.filter((booking) => booking.leadId !== linked.leadId),
      speakers: a.speakers,
      staff: a.staff,
      anchors,
      turns: a.turns,
    });
    return { several: blocking.length > 0, secondGuest: false };
  }
  const leadId = a.linked?.leadId ?? null;
  const several =
    a.guests.length > 1 ||
    [...a.anchorsByLead].some(([lead, anchors]) => lead !== leadId && anchors.some((at) => a.guests.includes(at))) ||
    (leadId
      ? a.booked.some((b) => b.leadId !== leadId && b.scheduledAt >= a.recordingStartAt)
      : new Set(a.booked.map((b) => b.leadId)).size > 1);
  return { several, secondGuest: false };
}
