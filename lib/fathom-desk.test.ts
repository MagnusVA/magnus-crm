import { describe, expect, it } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import type { Candidate, Speaker, Staff } from "@/convex/fathom/evidence";
import {
  bookingGap,
  clock,
  daysLeft,
  deskOrder,
  laterKey,
  nextAction,
  parseLater,
  peopleText,
  severalOnRecording,
  type DeskEvidence,
  type DeskRow,
} from "./fathom-desk";

const id = (value: string) => value as Id<"meetings">;
const lead = (value: string) => value as Id<"leads">;
const meeting = (over: Partial<DeskEvidence["choices"][number]> = {}): DeskEvidence["choices"][number] => ({
  meetingId: id("m1"),
  label: "Randy Young",
  scheduledAt: 0,
  status: "held",
  taken: false,
  likeness: "same",
  severalCalls: false,
  secondGuest: false,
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
const confirm = (over: Partial<NonNullable<DeskEvidence["confirm"]>> = {}): NonNullable<DeskEvidence["confirm"]> => ({
  meetingId: id("m9"),
  label: "Omar Haddad",
  scheduledAt: 5 * 60_000,
  status: "scheduled",
  leadId: lead("l9"),
  caller: { name: "iPhone", words: 300, firstMs: 40_000 },
  guests: 1,
  secondGuest: false,
  conflicts: [],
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
  splitHints: [],
  choices: [],
  severalCalls: false,
  ...over,
});

describe("what the main button does", () => {
  const next = (over: Partial<DeskEvidence>, row: Partial<Pick<DeskRow, "withdraw">> = {}) =>
    nextAction(evidence(over), { recordedAt: 0, ...row });

  it("saves a split only when every call is agreed, identified, and nobody is left out", () => {
    expect(next({ calls: [call()] }).kind).toBe("save_split");
    expect(next({ calls: [call(), call({ identified: false })] }).kind).toBe("set_times");
    expect(next({ calls: [call({ agreed: false })] }).kind).toBe("set_times");
  });

  it("asks about a guest or a booking the split leaves out", () => {
    const unclaimed = [{ name: "iPhone", startMs: 1, endMs: 2, alone: true }];
    const booked = [{ meetingId: id("m2"), label: "Omar Haddad", scheduledAt: 1 }];
    expect(next({ calls: [call()], unclaimed }).kind).toBe("add_call");
    expect(next({ calls: [call()], booked }).kind).toBe("add_call");
  });

  it("offers a near-name booking as one more call, in one press", () => {
    const hint = { speaker: "Omar Hadad", meetingId: id("m2"), label: "Omar Haddad", scheduledAt: 1 };
    const action = next({ calls: [call()], splitHints: [hint] });
    expect(action).toEqual({ kind: "add_suggested", hint });
  });

  it("offers a meeting only when one nearby, free booking has the caller's name and nobody else was on", () => {
    expect(next({ choices: [meeting(), meeting({ likeness: "part" }), meeting({ likeness: null })] }).kind).toBe("assign");
    expect(next({ choices: [meeting({ likeness: "part" })] }).kind).toBe("find");
    expect(next({ choices: [meeting({ status: "canceled" })] }).kind).toBe("find");
    expect(next({ choices: [meeting({ status: "no_show" })] }).kind).toBe("find");
    expect(next({ choices: [meeting({ scheduledAt: 4 * 3_600_000 })] }).kind).toBe("find");
    expect(next({ choices: [meeting({ severalCalls: true })] }).kind).toBe("find");
    expect(next({ choices: [meeting({ severalCalls: true })], shared: true }).kind).toBe("set_times");
  });

  it("never picks the free booking of a person who has two", () => {
    expect(next({ choices: [meeting({ taken: true }), meeting({ meetingId: id("m2") })] }).kind).toBe("find");
  });

  it("lays the one booking at that time beside the caller, and never places it without the press", () => {
    const action = next({ confirm: confirm() });
    expect(action.kind).toBe("confirm");
    if (action.kind !== "confirm") return;
    expect(action.meeting).toMatchObject({ meetingId: id("m9"), status: "scheduled", leadId: lead("l9"), severalCalls: false });
    // Someone else on it: the press asks first.
    const several = next({ confirm: confirm({ conflicts: ["several"], secondGuest: true }) });
    expect(several.kind === "confirm" && several.meeting.severalCalls && several.meeting.secondGuest).toBe(true);
  });

  it("doesn't offer to confirm a booking that has a recording or that a person refused", () => {
    expect(next({ confirm: confirm({ conflicts: ["taken"] }) }).kind).toBe("find");
    expect(next({ confirm: confirm({ conflicts: ["refused"] }) }).kind).toBe("find");
    // A name that differs is shown, and left for the person to judge.
    expect(next({ confirm: confirm({ conflicts: ["other_name"] }) }).kind).toBe("confirm");
  });

  it("prefers the caller's own name to the time", () => {
    expect(next({ choices: [meeting()], confirm: confirm() }).kind).toBe("assign");
  });

  it("takes back a link Magnus made alone", () => {
    expect(next({}, { withdraw: { meeting: "Randy Young", expectedRevision: 3 } }).kind).toBe("withdraw");
  });

  it("finds the meeting by hand once the transcript is gone", () => {
    expect(next({ transcript: "gone", severalCalls: true, shared: true }).kind).toBe("find");
    expect(next({ transcript: "gone", calls: [call({ agreed: false })] }).kind).toBe("find");
    expect(next({ transcript: "gone", calls: [call()], choices: [meeting({ severalCalls: true, likeness: null })] }).kind).toBe(
      "find",
    );
  });
});

describe("several people on one call", () => {
  const MIN = 60_000;
  const START = 1_000_000_000;
  const staff: Staff = { recorderEmail: "sam@team.com", recorderNames: ["Sam Closer"], users: [] };
  const speaker = (name: string, firstMs: number, words: number, email?: string): Speaker => ({
    name,
    ...(email ? { email } : {}),
    firstMs,
    lastMs: firstMs + 10 * MIN,
    words,
  });
  const booking = (meetingId: string, leadId: string, names: string[], at: number, status: Candidate["status"] = "held") => ({
    meetingId,
    leadId,
    scheduledAt: START + at,
    status,
    names,
    emails: [],
  });
  const mitchel = booking("m1", "l1", ["Mitchel York and Viktor", "Mitchel York"], 0);
  const run = (a: {
    overlap: boolean;
    speakers: Speaker[];
    anchors?: number[];
    others?: Candidate[];
    booked?: { leadId: string; scheduledAt: number }[];
  }) => {
    const guests = a.speakers.flatMap((s, at) => (at > 0 && s.words >= 10 ? [at] : []));
    return severalOnRecording<string, string>({
      overlap: a.overlap,
      shared: false,
      recordingStartAt: START,
      recordingEndAt: START + 60 * MIN,
      speakers: a.speakers,
      turns: [],
      staff,
      guests,
      anchorsByLead: new Map([["l1", a.anchors ?? [1]]]),
      linked: mitchel,
      others: a.others ?? [],
      booked: a.booked ?? [],
    });
  };
  const recorder = speaker("Sam Closer", 0, 400, "sam@team.com");

  it("counts a second guest as another call with the switch off", () => {
    const speakers = [recorder, speaker("Mitchel York", MIN, 300), speaker("Viktor", 2 * MIN, 80)];
    expect(run({ overlap: false, speakers })).toEqual({ several: true, secondGuest: false });
  });

  it("covers a second guest named on the booking with the switch on", () => {
    const speakers = [recorder, speaker("Mitchel York", MIN, 300), speaker("Viktor", 2 * MIN, 80)];
    expect(run({ overlap: true, speakers })).toEqual({ several: false, secondGuest: false });
  });

  it("asks about a second guest nothing ties to the booking, however little they said", () => {
    const speakers = [recorder, speaker("Mitchel York", MIN, 300), speaker("iPhone", 2 * MIN, 3)];
    expect(run({ overlap: true, speakers })).toEqual({ several: true, secondGuest: true });
    // With the switch off, three words are noise.
    expect(run({ overlap: false, speakers }).several).toBe(false);
  });

  it("lets the one caller nobody identified stand for the booked person, and asks about a second", () => {
    const one = [recorder, speaker("iPhone", MIN, 300)];
    expect(run({ overlap: true, speakers: one, anchors: [] })).toEqual({ several: false, secondGuest: false });
    const two = [recorder, speaker("iPhone", MIN, 300), speaker("Galaxy", 20 * MIN, 40)];
    expect(run({ overlap: true, speakers: two, anchors: [] })).toEqual({ several: true, secondGuest: true });
  });

  it("lets a booking nobody on the call resembles stand with the switch on, and not with it off", () => {
    const speakers = [recorder, speaker("Mitchel York", MIN, 300)];
    const dana = booking("m2", "l2", ["Dana Whitfield"], 45 * MIN);
    expect(run({ overlap: true, speakers, others: [dana] }).several).toBe(false);
    expect(run({ overlap: false, speakers, booked: [{ leadId: "l2", scheduledAt: dana.scheduledAt }] }).several).toBe(true);
  });

  it("keeps a canceled slot out unless its person is heard", () => {
    const canceled = booking("m2", "l2", ["Dana Whitfield"], 10 * MIN, "canceled");
    expect(run({ overlap: true, speakers: [recorder, speaker("Mitchel York", MIN, 300)], others: [canceled] }).several).toBe(
      false,
    );
    const heard = [recorder, speaker("Mitchel York", MIN, 300), speaker("Dana Whitfeld", 30 * MIN, 200)];
    expect(run({ overlap: true, speakers: heard, others: [canceled] }).several).toBe(true);
  });

  it("blocks on the next prospect arriving for their own booking", () => {
    const dana = booking("m2", "l2", ["Dana Whitfield"], 30 * MIN);
    const speakers = [recorder, speaker("Mitchel York", MIN, 300), speaker("Mitchel York", 28 * MIN, 50, "other@x.com")];
    // The second label carries an email that isn't the booking's: it isn't covered.
    expect(run({ overlap: true, speakers, others: [dana] })).toEqual({ several: true, secondGuest: true });
  });

  it("treats the same person's second booking as theirs", () => {
    const again = booking("m3", "l1", ["Mitchel York"], 15 * MIN);
    expect(run({ overlap: true, speakers: [recorder, speaker("Mitchel York", MIN, 300)], others: [again] }).several).toBe(
      false,
    );
  });
});

describe("the queue", () => {
  const row = (over: Partial<DeskRow>): DeskRow => ({
    recordingId: "r" as Id<"callRecordings">,
    group: "find_meeting",
    recordedAt: 0,
    minutes: 30,
    calls: [],
    partsRevision: 0,
    transcriptUntil: 1,
    ...over,
  });

  it("puts the quickest work first, then the oldest, and a lost transcript last in its group", () => {
    const gone = row({ recordedAt: 1, transcriptUntil: undefined });
    const old = row({ recordedAt: 2 });
    const recent = row({ recordedAt: 3 });
    const split = row({ group: "save_split", recordedAt: 9 });
    const link = row({ group: "check_link", recordedAt: 10 });
    expect([recent, gone, split, old, link].sort(deskOrder)).toEqual([link, split, old, recent, gone]);
  });

  it("names a row by who spoke", () => {
    expect(peopleText(["Dana"])).toBe("Dana");
    expect(peopleText(["Dana", "Rui"])).toBe("Dana and Rui");
    expect(peopleText(["Dana", "Rui", "Omar"])).toBe("Dana and 2 others");
    expect(peopleText(["Dana", "Rui"], 2)).toBe("Dana and 3 others");
  });

  it("keeps Later per tenant and user, and survives anything storage hands back", () => {
    expect(laterKey("t1:u1")).not.toBe(laterKey("t1:u2"));
    expect(parseLater(null)).toEqual([]);
    expect(parseLater("not json")).toEqual([]);
    expect(parseLater('{"a":1}')).toEqual([]);
    expect(parseLater('["r1", 2, "r2"]')).toEqual(["r1", "r2"]);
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
