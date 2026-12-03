import { describe, expect, it } from "vitest";
import {
  assessWhole,
  isStaffOnly,
  matchEvidence,
  nameRelation,
  nameTokens,
  staffForRecording,
  staffKind,
  summarizeSpeakers,
  type Candidate,
  type Speaker,
  type Staff,
} from "./evidence";

const MIN = 60_000;
const START = Date.UTC(2026, 10, 2, 18, 0);
const staff: Staff = {
  recorderEmail: "closer@team.test",
  recorderNames: ["Casey Closer"],
  users: [
    { email: "closer@team.test", name: "Casey Closer" },
    { email: "manager@team.test", name: "Morgan Lee" },
  ],
};
const speaker = (name: string, firstMin = 0, lastMin = 30, extra: Partial<Speaker> = {}): Speaker => ({
  name,
  firstMs: firstMin * MIN,
  lastMs: lastMin * MIN,
  words: 500,
  ...extra,
});
const closer = speaker("Casey Closer", 0, 60, { email: "closer@team.test" });
const booking = (
  meetingId: string,
  leadId: string,
  name: string,
  atMin = 0,
  emails: string[] = [],
): Candidate => ({ meetingId, leadId, scheduledAt: START + atMin * MIN, names: [name], emails });
const match = (
  speakers: Speaker[],
  candidates: Candidate[],
  extra: { inviteeEmails?: string[]; overflow?: boolean } = {},
) =>
  matchEvidence({
    recordingStartAt: START,
    inviteeEmails: extra.inviteeEmails ?? [],
    speakers,
    candidates,
    overflow: extra.overflow ?? false,
    staff,
  });

describe("nameTokens and nameRelation", () => {
  it("folds case and accents and drops device and title words", () => {
    expect(nameTokens("Coach José  NÚÑEZ")).toEqual(["jose", "nunez"]);
    expect(nameTokens("Alex’s iPhone")).toEqual(["alex"]);
    expect(nameTokens("iPhone")).toEqual([]);
  });
  it("matches whole tokens only", () => {
    expect(nameRelation("Dana Whitfield", "dana whitfield")).toBe("full");
    expect(nameRelation("Dana", "Dana Whitfield")).toBe("partial");
    expect(nameRelation("Coach Dana", "Dana Whitfield")).toBe("partial");
    expect(nameRelation("Dan", "Dana Whitfield")).toBeNull();
    expect(nameRelation("Ana", "Mariana Lopez")).toBeNull();
    expect(nameRelation("Dana Brooks", "Dana Whitfield")).toBeNull();
    expect(nameRelation("Μηνάς", "Minas Olympios")).toBeNull();
  });
});

describe("staffKind", () => {
  it("treats only the recorder and a staff email as proof", () => {
    expect(staffKind(closer, staff)).toBe("recorder");
    expect(staffKind(speaker("Casey Closer"), staff)).toBe("recorder");
    expect(staffKind(speaker("M. Lee", 0, 5, { email: "Manager@team.test" }), staff)).toBe("email");
    expect(staffKind(speaker("Morgan Lee"), staff)).toBe("name");
    expect(staffKind(speaker("Dana Whitfield"), staff)).toBeNull();
    expect(staffKind(speaker("Casey Closer", 0, 5, { email: "dana@client.test" }), staff)).toBeNull();
  });
  it("drops a call only when two or more proven staff spoke and nobody else", () => {
    // Fathom can put a whole sales call under the recorder's name.
    expect(isStaffOnly([closer], staff)).toBe(false);
    expect(isStaffOnly([closer, speaker("M", 0, 5, { email: "manager@team.test" })], staff)).toBe(true);
    // A prospect can share a team member's name: a name alone never drops the call.
    expect(isStaffOnly([closer, speaker("Morgan Lee")], staff)).toBe(false);
    expect(isStaffOnly([closer, speaker("iPhone")], staff)).toBe(false);
    expect(isStaffOnly([], staff)).toBe(false);
    // So is the recorder under their Magnus email and the Fathom login the recording was made with.
    const fathomLogin = staffForRecording(staff, { recordedByEmail: "casey@personal.test" });
    const alt = speaker("Casey", 0, 5, { email: "casey@personal.test" });
    expect(staffKind(alt, fathomLogin)).toBe("recorder");
    expect(isStaffOnly([closer, alt], fathomLogin)).toBe(false);
    // The recorder under two labels is one person, not a team call.
    expect(isStaffOnly([closer, speaker("Casey Closer")], staff)).toBe(false);
    // The recorder's name with no email, beside a team member: it could be a prospect with that name.
    expect(isStaffOnly([speaker("Casey Closer"), speaker("M", 0, 5, { email: "manager@team.test" })], staff)).toBe(false);
    // The recorder's name with someone else's email is someone else.
    expect(isStaffOnly([closer, speaker("Casey Closer", 0, 5, { email: "dana@client.test" })], staff)).toBe(false);
  });
});

describe("matchEvidence", () => {
  it("links a full speaker name with no help from the clock", () => {
    const { links, suggestions } = match(
      [closer, speaker("Dana Whitfield", 150, 180)],
      [booking("m1", "l1", "Dana Whitfield", 0)],
    );
    expect(links).toEqual([{ meetingId: "m1", leadId: "l1", method: "speaker_name", anchors: [1] }]);
    expect(suggestions).toEqual([]);
  });
  it("links a first name only when the speaker starts near the booking", () => {
    const candidates = [booking("m1", "l1", "Dana Whitfield", 0)];
    expect(match([closer, speaker("Dana", 2, 40)], candidates).links).toHaveLength(1);
    const late = match([closer, speaker("Dana", 45, 80)], candidates);
    expect(late.links).toEqual([]);
    expect(late.suggestions).toEqual(["m1"]);
  });
  it("links several prospects of one recording, each to their own booking", () => {
    const { links } = match(
      [closer, speaker("Dana Whitfield", 1, 40), speaker("Rui", 46, 90), speaker("iPhone", 95, 120)],
      [
        booking("m1", "l1", "Dana Whitfield", 0),
        booking("m2", "l2", "Rui Almeida", 45),
        booking("m3", "l3", "Sam Okafor", 90),
      ],
    );
    expect(links.map((l) => [l.meetingId, l.anchors])).toEqual([
      ["m1", [1]],
      ["m2", [2]],
    ]);
  });
  it("never links on time alone: a lone nearby booking is a suggestion", () => {
    const { links, suggestions } = match(
      [closer, speaker("iPhone")],
      [booking("m1", "l1", "Dana Whitfield", 0), booking("m2", "l2", "Rui Almeida", 90)],
    );
    expect(links).toEqual([]);
    expect(suggestions).toEqual(["m1"]);
  });
  it("does not link a first name shared by two booked people", () => {
    const { links } = match(
      [closer, speaker("Dana", 1, 30)],
      [booking("m1", "l1", "Dana Whitfield", 0), booking("m2", "l2", "Dana Brooks", 15)],
    );
    expect(links).toEqual([]);
  });
  it("suggests both bookings when the person has two, whatever their times", () => {
    const { links, suggestions } = match(
      [closer, speaker("Dana Whitfield", 1, 30)],
      [booking("m1", "l1", "Dana Whitfield", 0), booking("m2", "l1", "Dana Whitfield", -60)],
    );
    expect(links).toEqual([]);
    expect(suggestions.sort()).toEqual(["m1", "m2"]);
  });
  it("links by invitee or speaker email, ignoring staff and placeholder addresses", () => {
    const candidates = [booking("m1", "l1", "Rui Almeida", 0, ["rui@client.test"])];
    const invited = match([closer, speaker("iPhone")], candidates, {
      inviteeEmails: ["closer@team.test", "RUI@client.test"],
    });
    expect(invited.links).toEqual([
      { meetingId: "m1", leadId: "l1", method: "invitee_email", anchors: [] },
    ]);
    const spoken = match(
      [closer, speaker("R", 0, 30, { email: "rui@client.test" })],
      candidates,
    );
    expect(spoken.links[0]).toMatchObject({ method: "speaker_email", anchors: [1] });
    expect(
      match([closer], [booking("m9", "l9", "X Y", 0, ["closer@team.test"])], {
        inviteeEmails: ["closer@team.test"],
      }).links,
    ).toEqual([]);
  });
  it("never uses a team member's name as evidence", () => {
    const { links } = match(
      [closer, speaker("Morgan", 1, 30)],
      [booking("m1", "l1", "Morgan Reyes", 0)],
    );
    expect(links).toEqual([]);
  });
  it("ignores a few stray words and links nothing when the candidate read overflowed", () => {
    const candidates = [booking("m1", "l1", "Dana Whitfield", 0)];
    expect(match([closer, speaker("Dana Whitfield", 0, 1, { words: 4 })], candidates).links).toEqual([]);
    const cut = match([closer, speaker("Dana Whitfield")], candidates, { overflow: true });
    expect(cut.links).toEqual([]);
    expect(cut.suggestions).toEqual(["m1"]);
  });
});

describe("assessWhole", () => {
  const line = (name: string, min: number, text = "one two three four five six seven eight nine ten eleven") => ({
    speaker: name,
    ...(name === "Casey Closer" ? { email: "closer@team.test" } : {}),
    atMs: min * MIN,
    text,
  });
  const assess = (
    lines: ReturnType<typeof line>[],
    anchorNames: string[],
    extra: { links?: number; other?: number; method?: "invitee_email" | "speaker_name" } = {},
  ) => {
    const { speakers, turns } = summarizeSpeakers(lines);
    const anchors = speakers.flatMap((s, i) => (anchorNames.includes(s.name) ? [i] : []));
    return assessWhole({
      links: Array.from({ length: extra.links ?? 1 }, () => ({
        anchors,
        method: extra.method ?? ("speaker_name" as const),
      })),
      speakers,
      turns,
      staff,
      otherBookingsInInterval: extra.other ?? 0,
    });
  };
  const call = [line("Casey Closer", 0), line("Dana Whitfield", 1), line("Casey Closer", 5), line("Dana Whitfield", 8)];

  it("passes one identified prospect talking with the closer", () => {
    expect(assess(call, ["Dana Whitfield"])).toEqual({ whole: true });
  });
  it("fails without an identified speaker", () => {
    expect(assess(call, [])).toEqual({ whole: false, reason: "no_anchor" });
  });
  it("takes the one guest, or nobody, as the prospect the calendar event invited", () => {
    const unnamed = call.map((l) => (l.speaker === "Dana Whitfield" ? { ...l, speaker: "iPhone" } : l));
    expect(assess(unnamed, [], { method: "invitee_email" })).toEqual({ whole: true });
    expect(assess([line("Casey Closer", 0)], [], { method: "invitee_email" })).toEqual({ whole: true });
    const two = [...unnamed, line("Galaxy", 9)];
    expect(assess(two, [], { method: "invitee_email" })).toEqual({
      whole: false,
      reason: "unidentified_guest",
    });
    // The one guest carries an email, and it isn't the invited person's (or they would be identified).
    const emailed = unnamed.map((l) => (l.speaker === "iPhone" ? { ...l, email: "someone@else.test" } : l));
    expect(assess(emailed, [], { method: "invitee_email" })).toEqual({
      whole: false,
      reason: "unidentified_guest",
    });
  });
  it("fails on any other guest, even one who speaks inside the prospect's span", () => {
    const withGuest = [...call.slice(0, 2), line("iPhone", 3), ...call.slice(2)];
    expect(assess(withGuest, ["Dana Whitfield"])).toEqual({ whole: false, reason: "unidentified_guest" });
    // Even a couple of words: they are someone else's, and the whole transcript would carry them.
    const quiet = [...call.slice(0, 2), line("iPhone", 3, "hello there"), ...call.slice(2)];
    expect(assess(quiet, ["Dana Whitfield"])).toEqual({ whole: false, reason: "unidentified_guest" });
  });
  it("fails when a team member is known only by name", () => {
    const withManager = [...call, line("Morgan Lee", 9)];
    expect(assess(withManager, ["Dana Whitfield"])).toEqual({ whole: false, reason: "unidentified_guest" });
  });
  it("fails on a long silence from the prospect's side followed by more speech", () => {
    const gap = [...call, line("Casey Closer", 12), line("Dana Whitfield", 25)];
    expect(assess(gap, ["Dana Whitfield"])).toEqual({ whole: false, reason: "guest_gap" });
  });
  it("fails with a second link or another booking inside the recording", () => {
    expect(assess(call, ["Dana Whitfield"], { links: 2 })).toEqual({ whole: false, reason: "not_one_link" });
    expect(assess(call, ["Dana Whitfield"], { other: 1 })).toEqual({ whole: false, reason: "other_booking" });
  });
});
