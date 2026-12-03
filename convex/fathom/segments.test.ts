import { describe, expect, it } from "vitest";
import { summarizeSpeakers, type Staff } from "./evidence";
import {
  agreedCuts,
  anchorsFor,
  cutCandidates,
  guestFlags,
  rangesFor,
  segmentsFrom,
  type CutCandidate,
} from "./segments";

const MIN = 60_000;
const staff: Staff = {
  recorderEmail: "closer@team.test",
  recorderNames: ["Casey Closer"],
  users: [{ email: "closer@team.test", name: "Casey Closer" }],
};
const SENTENCE = "one two three four five six seven eight nine ten eleven twelve";
const line = (speaker: string, min: number, text = SENTENCE) => ({
  speaker,
  ...(speaker === "Casey Closer" ? { email: "closer@team.test" } : {}),
  atMs: min * MIN,
  text,
});
/** A conversation: the guest and the closer take turns, a line every minute. */
const talk = (guest: string, fromMin: number, toMin: number) =>
  Array.from({ length: toMin - fromMin + 1 }, (_, i) =>
    line(i % 2 === 0 ? guest : "Casey Closer", fromMin + i),
  );
/** Two prospects back to back: Dana 1-29, the closer alone at 31 and 44, Rui 45-79. */
const dana = talk("Dana Whitfield", 1, 29);
const rui = talk("Rui Almeida", 45, 79);
const twoCalls = [line("Casey Closer", 0), ...dana, line("Casey Closer", 31), line("Casey Closer", 44), ...rui];
const DANA_FIRST = 1;
const DANA_END = 1 + dana.length; // Dana's last line is her 29th-minute one
const CUT = DANA_END + 1; // the closer's line at minute 44, after the longest pause
const RUI_FIRST = DANA_END + 2;
function setup(lines: ReturnType<typeof line>[], bookingOffsetsMs: number[] = []) {
  const { speakers, turns } = summarizeSpeakers(lines);
  const guest = guestFlags(speakers, staff);
  const parts = anchorsFor<string>(speakers, staff, [
    { part: "dana", names: ["Dana Whitfield"], emails: [] },
    { part: "rui", names: ["Rui Almeida"], emails: [] },
  ]);
  const candidates = cutCandidates({ turns, guest, bookingOffsetsMs });
  return { speakers, turns, guest, parts, candidates: candidates as CutCandidate[] };
}
const ranges = (s: ReturnType<typeof setup>, cutLines: number[], parts = s.parts) =>
  rangesFor({ cutLines, parts, turns: s.turns, guest: s.guest, durationMs: 90 * MIN });

describe("cutCandidates", () => {
  it("offers the change of guests, placed at the longest pause between them", () => {
    const s = setup(twoCalls);
    expect(s.candidates).toEqual([
      { line: CUT, atMs: 44 * MIN, reason: "guests_change", lastGuestLine: DANA_END - 1, nextGuestLine: RUI_FIRST },
    ]);
  });
  it("offers a long silence from the guests' side and another booking's start time", () => {
    const lines = [...talk("iPhone", 0, 10), line("Casey Closer", 12), ...talk("iPhone", 20, 30)];
    const s = setup(lines, [25 * MIN]);
    expect(s.candidates.map((c) => [c.atMs / MIN, c.reason])).toEqual([
      [20, "silence"],
      [25, "booking"],
    ]);
    // A booking time next to another candidate is the same place.
    expect(setup(lines, [21 * MIN]).candidates.map((c) => c.reason)).toEqual(["silence"]);
    // So is one anywhere in the same stretch where no guest speaks.
    expect(setup(twoCalls, [40 * MIN]).candidates.map((c) => c.reason)).toEqual(["guests_change"]);
  });
  it("gives up when there are more places than can be judged", () => {
    const many = Array.from({ length: 40 }, (_, i) => line(`Guest ${i}`, i * 5));
    const { speakers, turns } = summarizeSpeakers(many);
    expect(cutCandidates({ turns, guest: guestFlags(speakers, staff), bookingOffsetsMs: [] })).toBeNull();
  });
});

describe("rangesFor", () => {
  it("gives each part its own person's lines and leaves the closer's handoff out", () => {
    const s = setup(twoCalls);
    expect(ranges(s, [CUT])).toEqual({
      ok: true,
      ranges: [
        { part: "dana", startLine: DANA_FIRST, endLineExclusive: DANA_END, startMs: 1 * MIN, endMs: 31 * MIN },
        { part: "rui", startLine: RUI_FIRST, endLineExclusive: twoCalls.length, startMs: 45 * MIN, endMs: 90 * MIN },
      ],
    });
  });
  it("refuses two parts in one segment, and a part nobody is identified for", () => {
    const s = setup(twoCalls);
    expect(ranges(s, [])).toMatchObject({ ok: false });
    expect(ranges(s, [CUT], [s.parts[0], { part: "sam", anchors: [] }])).toEqual({ ok: false, reason: "no_anchor" });
  });
  it("refuses a segment with a guest nobody identified", () => {
    const s = setup([...twoCalls.slice(0, 5), line("iPhone", 4.5), ...twoCalls.slice(5)]);
    expect(ranges(s, [CUT + 1])).toEqual({ ok: false, reason: "unanchored_guest_in_segment" });
  });
  it("lets a guest's few stray words pass", () => {
    const s = setup([...twoCalls.slice(0, 5), line("iPhone", 4.5, "hello there"), ...twoCalls.slice(5)]);
    expect(ranges(s, [CUT + 1])).toMatchObject({ ok: true });
  });
  it("refuses a cut through one person's speech", () => {
    const s = setup(twoCalls);
    expect(ranges(s, [5])).toEqual({ ok: false, reason: "anchor_spans_cut" });
    // The next prospect joins while the first is still saying goodbye.
    const overlap = [...twoCalls.slice(0, DANA_END), line("Rui Almeida", 29.5), line("Dana Whitfield", 30), ...twoCalls.slice(DANA_END)];
    expect(ranges(setup(overlap), [DANA_END + 3])).toMatchObject({ ok: false });
  });
  it("refuses a long silence from the prospect inside their own range", () => {
    const s = setup([line("Casey Closer", 0), line("Dana Whitfield", 1), line("Dana Whitfield", 20)]);
    expect(ranges(s, [], [s.parts[0]])).toEqual({ ok: false, reason: "guest_gap" });
  });
});

describe("agreedCuts", () => {
  const s = setup(twoCalls);
  const base = {
    candidates: s.candidates,
    turns: s.turns,
    guest: s.guest,
    gpt: { boundaries: [0], missedBoundaryLine: -1 },
    claude: { boundaries: [0], missedBoundaryLine: -1 },
    jev: { answers: [{ boundary: true, probability: 0.95 }], count: 2 },
  };
  it("returns the cut lines when all three agree", () => {
    expect(agreedCuts(base)).toEqual([CUT]);
    expect(segmentsFrom([CUT], s.turns.length)).toEqual([
      { startLine: 0, endLineExclusive: CUT },
      { startLine: CUT, endLineExclusive: twoCalls.length },
    ]);
  });
  it.each([
    ["GPT and Claude differ", { claude: { boundaries: [] } }],
    ["a voter saw a boundary code didn't offer", { gpt: { boundaries: [0], missedBoundaryLine: 7 } }],
    ["Jev answers the other way", { jev: { answers: [{ boundary: false, probability: 0.95 }], count: 1 } }],
    ["Jev isn't sure enough", { jev: { answers: [{ boundary: true, probability: 0.7 }], count: 2 } }],
    ["Jev counts a different number of calls", { jev: { answers: [{ boundary: true, probability: 0.95 }], count: 3 } }],
    ["a vote names a candidate that doesn't exist", { gpt: { boundaries: [4] }, claude: { boundaries: [4] } }],
  ])("returns nothing when %s", (_name, change) => {
    expect(agreedCuts({ ...base, ...change })).toBeNull();
  });
});
