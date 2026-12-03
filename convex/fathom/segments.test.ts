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
  const parts = anchorsFor<string, string>({
    recordingStartAt: 0,
    speakers,
    staff,
    parts: [
      { part: "dana", leadId: "dana" },
      { part: "rui", leadId: "rui" },
    ],
    leads: [
      { leadId: "dana", names: ["Dana Whitfield"], emails: [], scheduledAt: [0] },
      { leadId: "rui", names: ["Rui Almeida"], emails: [], scheduledAt: [45 * MIN] },
    ],
  });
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
        { part: "dana", startLine: DANA_FIRST, endLineExclusive: DANA_END, startMs: 1 * MIN, endMs: 31 * MIN, omitLines: [] },
        {
          part: "rui",
          startLine: RUI_FIRST,
          endLineExclusive: twoCalls.length,
          startMs: 45 * MIN,
          endMs: 90 * MIN,
          omitLines: [],
        },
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
  it("leaves a stray word from someone else out of the part it falls in", () => {
    const s = setup([...twoCalls.slice(0, 5), line("iPhone", 4.5, "hello there"), ...twoCalls.slice(5)]);
    const result = ranges(s, [CUT + 1]);
    expect(result).toMatchObject({ ok: true, ranges: [{ part: "dana", omitLines: [5] }, { part: "rui", omitLines: [] }] });
  });
  it("doesn't identify a speaker who could be another booked person", () => {
    const { speakers } = summarizeSpeakers(twoCalls.map((l) => (l.speaker === "Dana Whitfield" ? { ...l, speaker: "Dana" } : l)));
    const anchors = anchorsFor<string, string>({
      recordingStartAt: 0,
      speakers,
      staff,
      parts: [{ part: "dana", leadId: "dana" }],
      leads: [
        { leadId: "dana", names: ["Dana Whitfield"], emails: [], scheduledAt: [0] },
        // Booked around the same time, with no part of her own.
        { leadId: "other", names: ["Dana Brooks"], emails: [], scheduledAt: [10 * MIN] },
      ],
    });
    expect(anchors).toEqual([{ part: "dana", anchors: [] }]);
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
    ["Jev is sure of the other answer", { jev: { answers: [{ boundary: false, probability: 0.95 }], count: 2 } }],
    ["Jev counts a different number of calls", { jev: { answers: [{ boundary: true, probability: 0.95 }], count: 3 } }],
    ["a vote names a candidate that doesn't exist", { gpt: { boundaries: [4] }, claude: { boundaries: [4] } }],
  ])("returns nothing when %s", (_name, change) => {
    expect(agreedCuts({ ...base, ...change })).toBeNull();
  });
  it("doesn't let a place Jev is unsure of outweigh two voters who agree, when Jev's count matches", () => {
    expect(agreedCuts({ ...base, jev: { answers: [{ boundary: false, probability: 0.6 }], count: 2 } })).toEqual([CUT]);
    expect(agreedCuts({ ...base, jev: { answers: [{ boundary: false, probability: 0.6 }], count: 1 } })).toBeNull();
  });
  it("reads a line just after a place, with only the newcomer speaking in between, as yes to that place", () => {
    const late = { boundaries: [], missedBoundaryLine: RUI_FIRST + 4 };
    expect(agreedCuts({ ...base, gpt: late, claude: { ...late, missedBoundaryLine: RUI_FIRST + 5 } })).toEqual([CUT]);
    // A line inside the first person's conversation is a different place.
    const early = { boundaries: [0], missedBoundaryLine: 6 };
    expect(agreedCuts({ ...base, gpt: early, claude: early })).toBeNull();
    // So is one long after the newcomer started: a boundary nobody offered.
    const far = { boundaries: [], missedBoundaryLine: RUI_FIRST + 20 };
    expect(agreedCuts({ ...base, gpt: far, claude: far })).toBeNull();
  });
});
