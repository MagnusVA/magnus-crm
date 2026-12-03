import type { FunctionReturnType } from "convex/server";
import type { api } from "@/convex/_generated/api";

// What the Recordings desk offers for one recording. Pure, so the rules that
// decide when a single press is safe are tested on their own.

export type DeskEvidence = FunctionReturnType<typeof api.fathom.desk.evidence>;
export type DeskRow = FunctionReturnType<typeof api.fathom.desk.list>["page"][number];
export type DeskGroup = DeskRow["group"];
export type Choice = DeskEvidence["choices"][number];

export type NextAction =
  /** Every call's times are agreed, its person speaks in it, and nobody else is on the recording. */
  | { kind: "save_split" }
  /** The calls are agreed, but someone else spoke outside them, or was booked while it ran. */
  | {
      kind: "add_call";
      guest?: DeskEvidence["unclaimed"][number];
      booking?: DeskEvidence["booked"][number];
    }
  | { kind: "set_times" }
  | { kind: "assign"; meeting: Choice }
  /** Nothing is sure enough to offer: the person picks. */
  | { kind: "choose" };

/** A booking further away than this may be another call with the same person. */
const NEAR_MS = 3 * 60 * 60_000;

/** Neither canceled nor missed. */
const mayHaveHappened = (meeting: Pick<Choice, "status">) =>
  meeting.status === "held" || meeting.status === "scheduled";

export function nextAction(evidence: DeskEvidence, recordedAt: number): NextAction {
  const { calls, unclaimed, booked, choices } = evidence;
  // Times can't be set or saved once the transcript is gone.
  const readable = evidence.transcript === "ready";
  if (calls.length > 0) {
    if (!readable) return { kind: "choose" };
    if (!calls.every((call) => call.agreed && call.identified)) return { kind: "set_times" };
    const guest = unclaimed[0];
    // Which booking a guest was is a guess only when there is one to guess.
    const booking = booked.length === 1 || !guest ? booked[0] : undefined;
    if (!guest && !booking) return { kind: "save_split" };
    return { kind: "add_call", guest, booking };
  }
  // Their bookings around that time. Counted before asking which is free: when
  // one person has two and one has a recording, the other isn't the answer.
  const theirs = choices.filter(
    (meeting) =>
      meeting.likeness === "close" &&
      mayHaveHappened(meeting) &&
      Math.abs(meeting.scheduledAt - recordedAt) <= NEAR_MS,
  );
  if (theirs.length === 1 && !theirs[0].taken && !theirs[0].severalCalls) return { kind: "assign", meeting: theirs[0] };
  return readable && evidence.severalCalls ? { kind: "set_times" } : { kind: "choose" };
}

const GROUP_ORDER: DeskGroup[] = ["save_split", "set_times", "confirm_meeting", "find_meeting"];

/** By what to press, then the oldest first: its transcript goes first. One with none left has no hurry. */
export function deskOrder(a: DeskRow, b: DeskRow): number {
  return (
    GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) ||
    Number(a.transcriptUntil === undefined) - Number(b.transcriptUntil === undefined) ||
    a.recordedAt - b.recordedAt
  );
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
