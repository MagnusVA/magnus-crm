import { describe, expect, it } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { bookingGap, clock, daysLeft, deskOrder, nextAction, type DeskEvidence, type DeskRow } from "./fathom-desk";

const id = (value: string) => value as Id<"meetings">;
const meeting = (over: Partial<DeskEvidence["choices"][number]> = {}): DeskEvidence["choices"][number] => ({
  meetingId: id("m1"),
  label: "Randy Young",
  scheduledAt: 0,
  status: "held",
  taken: false,
  likeness: "close",
  speakers: ["Randy Y"],
  severalCalls: false,
  ...over,
});
const call = (over: Partial<DeskEvidence["calls"][number]> = {}): DeskEvidence["calls"][number] => ({
  meetingId: id("m1"),
  label: "Randy Young",
  scheduledAt: 0,
  startMs: 0,
  endMs: 60_000,
  agreed: true,
  identified: true,
  speakers: ["Randy Y"],
  first: [],
  last: [],
  ...over,
});
const evidence = (over: Partial<DeskEvidence> = {}): DeskEvidence => ({
  partsRevision: 0,
  reviewToken: "0:-",
  shared: false,
  url: "",
  durationMs: 3_600_000,
  transcript: "ready",
  speakers: [],
  opening: [],
  calls: [],
  unclaimed: [],
  booked: [],
  choices: [],
  severalCalls: false,
  ...over,
});

describe("what one press may do", () => {
  const next = (over: Partial<DeskEvidence>) => nextAction(evidence(over), 0);

  it("saves a split only when every call is agreed, identified, and nobody is left out", () => {
    expect(next({ calls: [call()] }).kind).toBe("save_split");
    expect(next({ calls: [call(), call({ identified: false })] }).kind).toBe("set_times");
    expect(next({ calls: [call({ agreed: false })] }).kind).toBe("set_times");
  });

  it("asks about a guest or a booking the split leaves out, and pairs them only when there is one of each", () => {
    const guest = { name: "iPhone", startMs: 1, endMs: 2 };
    const omar = { meetingId: id("m2"), label: "Omar Haddad", scheduledAt: 1 };
    expect(next({ calls: [call()], unclaimed: [guest] })).toEqual({ kind: "add_call", guest });
    expect(next({ calls: [call()], booked: [omar] })).toEqual({ kind: "add_call", booking: omar });
    expect(next({ calls: [call()], unclaimed: [guest], booked: [omar] })).toMatchObject({ guest, booking: omar });
    expect(next({ calls: [call()], unclaimed: [guest], booked: [omar, { ...omar, label: "Lia" }] })).toEqual({
      kind: "add_call",
      guest,
    });
  });

  it("offers a meeting only when one nearby, free booking has the caller's name and nobody else was on", () => {
    expect(next({ choices: [meeting(), meeting({ likeness: "first" }), meeting({ likeness: null })] }).kind).toBe("assign");
    expect(next({ choices: [meeting({ likeness: "first" })] }).kind).toBe("choose");
    expect(next({ choices: [meeting({ status: "canceled" })] }).kind).toBe("choose");
    expect(next({ choices: [meeting({ status: "no_show" })] }).kind).toBe("choose");
    expect(next({ choices: [meeting({ scheduledAt: 4 * 3_600_000 })] }).kind).toBe("choose");
    expect(next({ choices: [meeting({ severalCalls: true })], severalCalls: true }).kind).toBe("set_times");
  });

  it("never picks the free booking of a person who has two", () => {
    expect(next({ choices: [meeting({ taken: true }), meeting({ meetingId: id("m2") })] }).kind).toBe("choose");
  });

  it("offers no times once the transcript is gone", () => {
    expect(next({ transcript: "gone", severalCalls: true, shared: true }).kind).toBe("choose");
    expect(next({ transcript: "gone", calls: [call({ agreed: false })] }).kind).toBe("choose");
  });
});

describe("the queue", () => {
  const row = (over: Partial<DeskRow>): DeskRow => ({
    recordingId: "r" as Id<"callRecordings">,
    group: "find_meeting",
    recordedAt: 0,
    minutes: 30,
    people: [],
    linked: false,
    partsRevision: 0,
    transcriptUntil: 1,
    ...over,
  });

  it("puts the quickest work first, then the oldest, and a lost transcript last in its group", () => {
    const gone = row({ recordedAt: 1, transcriptUntil: undefined });
    const old = row({ recordedAt: 2 });
    const recent = row({ recordedAt: 3 });
    const split = row({ group: "save_split", recordedAt: 9 });
    expect([recent, gone, split, old].sort(deskOrder)).toEqual([split, old, recent, gone]);
  });

  it("says how long a transcript has, only in its last week", () => {
    const day = 86_400_000;
    expect(daysLeft({ transcriptUntil: 3.5 * day }, 0)).toBe(3);
    expect(daysLeft({ transcriptUntil: 8 * day }, 0)).toBeNull();
    expect(daysLeft({ transcriptUntil: undefined }, 0)).toBeNull();
  });

  it("writes times the way people say them", () => {
    expect([clock(2_530_000), clock(3_730_000)]).toEqual(["42:10", "1:02:10"]);
    expect([bookingGap(0, 0), bookingGap(240_000, 0), bookingGap(0, 7_200_000)]).toEqual(["same time", "4 min later", "2 h earlier"]);
  });
});
