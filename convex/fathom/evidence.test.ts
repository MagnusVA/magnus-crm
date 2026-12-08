import { describe, expect, it } from "vitest";
import {
  assessWhole,
  blockingBookings,
  guestResemblesAny,
  isStaffOnly,
  listedOnly,
  matchEvidence,
  nameRelation,
  nameTokens,
  resembles,
  splitSuggestions,
  staffForRecording,
  staffKind,
  summarizeSpeakers,
  timeNameMatch,
  uncoveredGuests,
  waitingReason,
  type BookingOverlap,
  type Candidate,
  type Speaker,
  type Staff,
  type WholeVerdict,
} from "./evidence";
import { anchorsFor } from "./segments";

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

describe("resembles", () => {
  it.each([
    ["joins Bob Berri's full name", "bobberri", "Bob Berri", true],
    ["allows a substitution on one long token", "Dana Whitfeld", "Dana Whitfild", true],
    ["allows a deleted letter on one long token", "Bob Berr", "Bob Berri", true],
    ["allows an extra letter on one long token", "Bob Berrii", "Bob Berri", true],
    ["rejects a first name alone", "Coach Bob", "Bob Berri", false],
    ["rejects a generic label", "iPhone", "Bob Berri", false],
    ["rejects a different surname", "Bob Brooks", "Bob Berri", false],
    ["rejects changes to two long tokens", "Dina Whitfeld", "Diana Whitfield", false],
  ])("%s", (_behavior, label, name, expected) => {
    expect(resembles(label, name)).toBe(expected);
  });

  it("keeps a near-name split suggestion out of the exact matcher and split anchors", () => {
    const speakers = [closer, speaker("Dana Whitfield"), speaker("bobberri")];
    const candidates = [booking("m1", "l1", "Dana Whitfield"), booking("m2", "l2", "Bob Berri")];
    expect(splitSuggestions({ speakers, staff, linkedAnchors: [1], candidates })).toEqual([
      { meetingId: "m2", speakerIndex: 2 },
    ]);
    expect(match(speakers, candidates).links.map((link) => link.meetingId)).toEqual(["m1"]);
    expect(anchorsFor({
      recordingStartAt: START,
      speakers,
      staff,
      parts: [{ part: "m2", leadId: "l2" }],
      leads: [{ leadId: "l2", names: ["Bob Berri"], emails: [], scheduledAt: [START] }],
    })).toEqual([{ part: "m2", anchors: [] }]);
  });
});

describe("whole calls with the overlap rule", () => {
  const person = speaker("Mitchel York", 1, 9);
  const linkedBooking = booking("m1", "l1", "Mitchel York and Viktor");
  const overlap: BookingOverlap = {
    recordingStartAt: START,
    recordingEndAt: START + 60 * MIN,
    linkedBooking,
    otherBookings: [],
  };
  const assess = (speakers: Speaker[], options: {
    anchors?: number[];
    method?: "speaker_name" | "invitee_email";
    count?: number;
    legacyOtherBookings?: number;
    overlap?: BookingOverlap | false;
  } = {}) => assessWhole({
    links: Array.from({ length: options.count ?? 1 }, () => ({
      anchors: options.anchors ?? [1], method: options.method ?? "speaker_name",
    })),
    speakers,
    turns: speakers.flatMap((s, at) => [s.firstMs, s.lastMs].map((atMs) => ({ speaker: at, atMs, words: s.words }))),
    staff,
    otherBookingsInInterval: options.legacyOtherBookings ?? 0,
  }, options.overlap);

  it.each<{ behavior: string; speakers: Speaker[]; options?: Parameters<typeof assess>[1]; expected: WholeVerdict }>([
    { behavior: "an identified guest", speakers: [closer, person], expected: { whole: true } },
    { behavior: "a missing name anchor", speakers: [closer, person], options: { anchors: [] }, expected: { whole: false, reason: "no_anchor" } },
    { behavior: "an unnamed invitee", speakers: [closer, speaker("iPhone", 1, 9)], options: { anchors: [], method: "invitee_email" }, expected: { whole: true } },
    { behavior: "a no-show invitee", speakers: [closer], options: { anchors: [], method: "invitee_email" }, expected: { whole: true } },
    { behavior: "a named companion", speakers: [closer, person, speaker("Viktor", 3, 5)], expected: { whole: false, reason: "unidentified_guest" } },
    { behavior: "a gap in guest speech", speakers: [closer, speaker("Mitchel York", 1, 11)], expected: { whole: false, reason: "guest_gap" } },
    { behavior: "an additional link", speakers: [closer, person], options: { count: 2 }, expected: { whole: false, reason: "not_one_link" } },
    { behavior: "another booking", speakers: [closer, person], options: { legacyOtherBookings: 1 }, expected: { whole: false, reason: "other_booking" } },
  ])("preserves the existing verdict with the overlap rule off for $behavior", ({ speakers, options, expected }) => {
    expect(assess(speakers, options)).toEqual(expected);
    expect(assess(speakers, { ...options, overlap: false })).toEqual(expected);
  });

  it("keeps a brief second speaker without positive evidence out of a whole call", () => {
    const speakers = [closer, person, speaker("iPhone", 3, 3, { words: 1 })];
    expect(uncoveredGuests({ speakers, staff, anchors: [1], linkedBooking })).toEqual([2]);
    expect(assess(speakers, { overlap })).toEqual({ whole: false, reason: "unidentified_guest" });
  });

  it("accepts a companion explicitly named in the booking", () => {
    const speakers = [closer, person, speaker("Viktor", 3, 5)];
    expect(uncoveredGuests({ speakers, staff, anchors: [1], linkedBooking })).toEqual([]);
    expect(assess(speakers, { overlap })).toEqual({ whole: true });
  });

  it("accepts a companion whose email is on the booking", () => {
    const guest = speaker("Galaxy", 3, 5, { email: " Companion@Client.test " });
    expect(assess([closer, person, guest], {
      overlap: { ...overlap, linkedBooking: { ...linkedBooking, emails: ["companion@client.test"] } },
    })).toEqual({ whole: true });
  });

  it("rejects an interleaved hand-off and blocks the next booking even without a name match", () => {
    const { speakers, turns } = summarizeSpeakers([
      { speaker: closer.name, email: closer.email, atMs: 0, text: "Hello" },
      { speaker: person.name, atMs: MIN, text: "one two three four five six seven eight nine ten" },
      { speaker: "iPhone", atMs: 4 * MIN, text: " " },
      { speaker: "iPhone", atMs: 6 * MIN, text: "one two three four five six seven eight nine ten" },
      { speaker: person.name, atMs: 7 * MIN, text: "Goodbye" },
      { speaker: "iPhone", atMs: 9 * MIN, text: "Hello again" },
    ]);
    const next = { ...booking("m2", "l2", "Bob Berri", 11), status: "scheduled" as const };
    const context = { ...overlap, otherBookings: [next] };
    expect(blockingBookings({ ...context, speakers, turns, staff, anchors: [1] })).toEqual(["m2"]);
    expect(assessWhole({
      speakers, turns, staff, links: [{ anchors: [1], method: "speaker_name" }], otherBookingsInInterval: 1,
    }, context)).toEqual({ whole: false, reason: "unidentified_guest" });
  });

  it("ignores an unattended canceled booking in place of the legacy other-booking count", () => {
    const other = { ...booking("m2", "l2", "Bob Berri", 5), status: "canceled" as const };
    const context = { ...overlap, otherBookings: [other] };
    const speakers = [closer, person];
    expect(blockingBookings({ ...context, speakers, staff, anchors: [1] })).toEqual([]);
    expect(assess(speakers, { overlap: context, legacyOtherBookings: 1 })).toEqual({ whole: true });
  });

  it("blocks a canceled booking when its person is heard and a no-show when its email is heard", () => {
    const otherBookings = [
      { ...booking("m2", "l2", "Bob Berri", -20), status: "canceled" as const },
      { ...booking("m3", "l3", "Dana Whitfield", 60, ["dana@client.test"]), status: "no_show" as const },
      { ...booking("m4", "l2", "Bob Berri", -21), status: "canceled" as const },
    ];
    const speakers = [closer, person, speaker("bobberri", 3, 5), speaker("Galaxy", 4, 6, { email: " Dana@Client.test " })];
    expect(blockingBookings({ ...overlap, otherBookings, speakers, staff, anchors: [1] })).toEqual(["m2", "m3"]);
  });

  it("blocks a held booking when real guest speech falls into two disjoint groups", () => {
    const other = { ...booking("m2", "l2", "Bob Berri", 45), status: "held" as const };
    const speakers = [closer, person, speaker("iPhone", 10, 12)];
    expect(blockingBookings({ ...overlap, otherBookings: [other], speakers, staff, anchors: [1] })).toEqual(["m2"]);
  });

  it("uses a blocker even when every speaking guest is covered by the linked booking", () => {
    const other = { ...booking("m2", "l2", "Viktor Berri", 40), status: "scheduled" as const };
    const context = { ...overlap, otherBookings: [other] };
    const speakers = [closer, person, speaker("Viktor Berri", 3, 5, { email: "viktor@client.test" })];
    const withEmail = { ...context, linkedBooking: { ...linkedBooking, emails: ["viktor@client.test"] } };
    expect(assess(speakers, { overlap: withEmail })).toEqual({ whole: false, reason: "other_booking" });
  });

  it("keeps two overlapping unidentified guests waiting on an invitee-email link", () => {
    const speakers = [closer, speaker("iPhone", 1, 9), speaker("Galaxy", 2, 7)];
    expect(assess(speakers, { anchors: [], method: "invitee_email", overlap })).toEqual({
      whole: false, reason: "unidentified_guest",
    });
  });
});

describe("timeNameMatch", () => {
  const booked = { ...booking("m1", "l1", "Bob Berri"), status: "scheduled" as const };
  const later = { ...booking("m2", "l2", "Bob Brooks", 180), status: "held" as const };
  const find = (guest: Speaker, candidates: Candidate[], overflow = false) =>
    timeNameMatch({ recordingStartAt: START, speakers: [closer, guest], candidates, staff, overflow });

  it("links one real guest whose full name resembles the only scheduled booking", () => {
    expect(find(speaker("bobberri"), [booked])).toEqual({ kind: "link", meetingId: "m1", leadId: "l1", anchor: 1 });
  });

  it("offers confirmation for a first name shared with a booking three hours away", () => {
    expect(find(speaker("Bob"), [booked, later])).toEqual({ kind: "confirm", meetingId: "m1" });
    expect(find(speaker("Bob Berri"), [booked, later])?.kind).toBe("link");
  });

  it("returns nothing with two scheduled or held bookings at the inclusive window boundaries", () => {
    expect(find(speaker("Bob Berri"), [
      { ...booked, scheduledAt: START - 20 * MIN },
      { ...later, scheduledAt: START + 10 * MIN },
    ])).toBeNull();
  });

  it("rejects a guest email on a different candidate even outside the window", () => {
    expect(find(speaker("Bob Berri", 0, 9, { email: " Other@Client.test " }), [
      booked, { ...later, emails: ["other@client.test"] },
    ])).toBeNull();
  });

  it("rejects another person's full-name match and allows a second slot for the same person outside the window", () => {
    const sameName = { ...later, names: booked.names };
    expect(find(speaker("Bob Berri"), [booked, sameName])).toBeNull();
    expect(find(speaker("Bob Berri"), [booked, { ...sameName, leadId: booked.leadId }])?.kind).toBe("link");
  });

  it("rejects capped candidates and bookings with missing or canceled attendance", () => {
    expect(find(speaker("Bob Berri"), [booked], true)).toBeNull();
    expect(find(speaker("Bob Berri"), [{ ...booked, status: undefined }])).toBeNull();
    expect(find(speaker("Bob Berri"), [{ ...booked, status: "canceled" }])).toBeNull();
  });

  it("requires exactly one non-staff guest with real speech", () => {
    const manager = speaker("Morgan Lee", 0, 9, { email: "manager@team.test" });
    const withGuests = (...guests: Speaker[]) =>
      timeNameMatch({ recordingStartAt: START, speakers: [closer, manager, ...guests], candidates: [booked], staff });
    const bob = speaker("Bob Berri");
    expect(withGuests({ ...bob, words: 1 })).toBeNull();
    expect(withGuests(bob, speaker("iPhone"))).toBeNull();
    expect(withGuests(bob, speaker("iPhone", 0, 5, { words: 1 }))).toEqual({
      kind: "link", meetingId: "m1", leadId: "l1", anchor: 2,
    });
  });
});

describe("listedOnly", () => {
  it("requires entries for staff plus a prospect and normalizes email and full labels", () => {
    const speakers = [closer, speaker("Morgan Lee", 1, 5, { email: "Manager@Team.test" }), speaker("Bob Berri")];
    const manager = { kind: "email" as const, value: " manager@team.test " };
    expect(listedOnly({ speakers, staff, entries: [manager] })).toBe(false);
    expect(listedOnly({ speakers, staff, entries: [manager, { kind: "label", value: "Bob" }] })).toBe(false);
    expect(listedOnly({ speakers, staff, entries: [manager, { kind: "label", value: "  BOB BERRI " }] })).toBe(true);
  });

  it("catches a prospect who shares a listed label with the name veto", () => {
    const speakers = [closer, speaker("bobberri")];
    expect(listedOnly({ speakers, staff, entries: [{ kind: "label", value: "bobberri" }] })).toBe(true);
    expect(guestResemblesAny({ speakers, staff, names: ["Bob Berri"] })).toBe(true);
    expect(guestResemblesAny({ speakers, staff, names: [closer.name, "Bob Brooks"] })).toBe(false);
  });

  it("needs no entry for a team member proven by email, and one for a team member known only by name", () => {
    const team = { ...staff, users: [...staff.users, { email: "manager@team.test", name: "Morgan Lee" }] };
    const entries = [{ kind: "label" as const, value: "Bob Berri" }];
    const byEmail = [closer, speaker("Morgan Lee", 1, 5, { email: "manager@team.test" }), speaker("Bob Berri")];
    expect(listedOnly({ speakers: byEmail, staff: team, entries })).toBe(true);
    const byName = [closer, speaker("Morgan Lee", 1, 5), speaker("Bob Berri")];
    expect(listedOnly({ speakers: byName, staff: team, entries })).toBe(false);
    // Team members alone are not a listed contact's call.
    expect(listedOnly({ speakers: byEmail.slice(0, 2), staff: team, entries })).toBe(false);
  });

  it("matches a Zoom name whatever its spacing and case", () => {
    const speakers = [closer, speaker("  bob   BERRI ")];
    expect(listedOnly({ speakers, staff, entries: [{ kind: "label", value: "Bob Berri" }] })).toBe(true);
  });

  it("requires a speaking guest when only the recorder spoke", () => {
    const speakers = [closer, speaker("Bob Berri", 2, 3, { words: 0 })];
    expect(listedOnly({ speakers, staff, entries: [{ kind: "label", value: closer.name }] })).toBe(false);
  });
});

describe("waitingReason", () => {
  it("prefers missing transcript, recorder-only speech, overflow and several calls in order", () => {
    const evidence = {
      hasTranscript: true, speakers: [closer], staff, overflow: true, several: true, linkCount: 0,
      whole: { whole: false, reason: "not_one_link" } as const,
    };
    expect(waitingReason({ ...evidence, hasTranscript: false })).toBe("no_transcript");
    expect(waitingReason(evidence)).toBe("recorder_only");
    const withGuest = { ...evidence, speakers: [closer, speaker("iPhone")] };
    expect(waitingReason(withGuest)).toBe("overflow");
    expect(waitingReason({ ...withGuest, overflow: false })).toBe("several");
    expect(waitingReason({ ...withGuest, overflow: false, several: false })).toBe("no_link");
    expect(waitingReason({
      ...withGuest, overflow: false, several: false, linkCount: 1, whole: { whole: false, reason: "guest_gap" },
    })).toBe("guest_gap");
  });
});
