import { expect, it } from "vitest";
import type { Id } from "../_generated/dataModel";
import type { Roster } from "./catalog";
import { classifyRoster, sameForms } from "./rosterRefresh";
import type { Catalog, Mappings } from "./schema";

const shared = "cal_shared";
const standalone = "cal_standalone";
const formId = "frm_shared";
const programId = "program_fixture" as Id<"tenantPrograms">;
const a = "mem_a";
const b = "mem_b";
const c = "mem_c";
const d = "mem_d";
const caps = { [a]: 1, [b]: 2, [c]: 3, [d]: 4 };
type Host = keyof typeof caps;

function calendar(id: string, hosts: Host[]): Catalog["calendars"][number] {
  return {
    id,
    name: id,
    active: true,
    duration: 30,
    health: id === shared ? "operational" : undefined,
    hosts: [...hosts],
    policy: {
      assignment: "round_robin",
      formId: id === shared ? formId : null,
      bufferBefore: 5,
      bufferAfter: 10,
      minimumNotice: 60,
      windowDays: 14,
      capacities: hosts.map((id) => caps[id]),
    },
  };
}

function fixture(before: Host[] = [a, c], after: Host[] = [a, b, c]) {
  const hosts = [a, b, c, d].map((memberId) => ({
    memberId,
    userId: `user_${memberId}` as Id<"users">,
  }));
  const previous: Catalog = {
    members: hosts.map(({ memberId: id }) => ({
      id, name: id, email: `${id}@example.test`, active: true, takesCalls: true, pickable: true,
    })),
    calendars: [calendar(shared, before), calendar(standalone, [d])],
    forms: [{
      id: formId,
      name: "Shared form",
      live: true,
      url: "https://calvana.com/book/fixture/shared",
      updatedAt: "2026-01-01T00:00:00Z",
      calendars: [shared],
      questions: [{
        id: "question_fixture", text: "Your handle", type: "text", required: true, options: [], contact: "",
      }],
    }],
  };
  const next = structuredClone(previous);
  next.calendars[0] = calendar(shared, after);
  const setup: Mappings = {
    hosts,
    calendars: [shared, standalone].map((calendarId) => ({ calendarId, programId })),
    forms: [{ formId, purpose: "program", shared: true, teamIds: [] }],
    analytics: false,
  };
  const people: Roster = {
    closers: hosts.map(({ memberId, userId: id }) => ({
      id, name: memberId, email: `${memberId}@example.test`, pending: false,
    })),
    programs: [{ id: programId, name: "Fixture program", linkCode: "fixture" }],
    teams: [],
  };
  return { previous, next, setup, people };
}

const changes: Array<{ name: string; before: Host[]; after: Host[]; health?: string }> = [
  { name: "host addition that shifts the retained capacity index", before: [a, c], after: [a, b, c] },
  { name: "host drop when the calendar has no available times", before: [a, c], after: [c], health: "no_availability" },
  { name: "equal-size host swap", before: [a, c], after: [b, c] },
  { name: "reversal of an accepted swap", before: [b, c], after: [a, c] },
];

it.each(changes)("accepts $name", ({ before, after, health }) => {
  const { previous, next, setup, people } = fixture(before, after);
  if (health) next.calendars[0].health = health;
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "candidate", calendarIds: [shared] });
});

it("accepts a drop after the removed host becomes inactive and an unrelated closer is archived", () => {
  const { previous, next, setup, people } = fixture([a, c], [c]);
  next.members[0].active = false;
  people.closers = people.closers.filter(({ id }) => id !== setup.hosts[0].userId && id !== setup.hosts[3].userId);
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "candidate", calendarIds: [shared] });
});

it("checks a mapped calendar outside every form independently", () => {
  const { previous, next, setup, people } = fixture([a], [a]);
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "same" });
  next.calendars[1] = calendar(standalone, [c, d]);
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "candidate", calendarIds: [standalone] });
  next.calendars[0] = calendar(shared, [a, b]);
  const result = classifyRoster(previous, next, setup, people);
  expect(result.kind).toBe("candidate");
  if (result.kind === "candidate") expect([...result.calendarIds].sort()).toEqual([shared, standalone]);
});

it("detects an unselected live form dropping a standalone calendar between reads", () => {
  const { previous, next, setup, people } = fixture([a], [a]);
  next.calendars[1] = calendar(standalone, [c, d]);
  previous.forms.push({ ...previous.forms[0], id: "frm_other", calendars: [standalone] });
  expect(sameForms(previous.forms, next.forms, setup)).toBe(false);
  expect(sameForms(next.forms, previous.forms, setup)).toBe(false);
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
  previous.forms[1].calendars = ["cal_unrelated"];
  expect(sameForms(previous.forms, next.forms, setup)).toBe(true);
  expect(classifyRoster(previous, next, setup, people).kind).toBe("candidate");
});

it.each(["checking", "degraded"])("defers an otherwise eligible change while the calendar is %s", (health) => {
  const { previous, next, setup, people } = fixture();
  next.calendars[0].health = health;
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "defer", calendarIds: [shared] });
});

it("classifies a healthy return to the original pending pool as a candidate", () => {
  const { previous, next, setup, people } = fixture([a, c], [a, c]);
  expect(classifyRoster(previous, next, setup, people, [shared])).toEqual({ kind: "candidate", calendarIds: [shared] });
});

it.each(["personal", "return"] as const)("requires approval for a dedicated %s host swap", (purpose) => {
  const { previous, next, setup, people } = fixture([a], [b]);
  setup.forms[0].purpose = purpose;
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});

it("requires approval for a Direct host swap", () => {
  const { previous, next, setup, people } = fixture([a], [a]);
  setup.calendars[1].programId = null;
  next.calendars[1] = calendar(standalone, [b]);
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});

it("requires approval when an otherwise unchanged sibling destination cannot route", () => {
  const { previous, next, setup, people } = fixture();
  previous.forms[0].calendars.push(standalone);
  next.forms[0].calendars.push(standalone);
  setup.calendars.pop();
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});

it("requires the saved mapping even when the host was removed", () => {
  const { previous, next, setup, people } = fixture([a, c], [c]);
  setup.hosts.shift();
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});

const manualCases: Record<string, (value: ReturnType<typeof fixture>) => void> = {
  "an unmapped new host": ({ setup }) => { setup.hosts.splice(1, 1); },
  "an unknown new member": ({ next }) => { next.members.splice(1, 1); },
  "a pending closer on the resulting pool": ({ people }) => { people.closers[1].pending = true; },
  "an unpickable retained member": ({ next }) => { next.members[2].pickable = false; },
  "an archived program": ({ people }) => { people.programs = []; },
  "duplicate host IDs in the calendar": ({ next }) => { next.calendars[0] = calendar(shared, [a, a, c]); },
  "a closer mapped to two members": ({ setup }) => { setup.hosts[1].userId = setup.hosts[0].userId; },
  "an empty host pool": ({ next }) => { next.calendars[0] = calendar(shared, []); },
  "a disabled calendar": ({ next }) => { next.calendars[0].active = false; },
  "missing health on a form destination": ({ next }) => { next.calendars[0].health = undefined; },
  "a standalone calendar still booked by a live form": ({ previous, next }) => {
    for (const catalog of [previous, next]) {
      catalog.forms.push({ ...catalog.forms[0], id: "frm_other", calendars: [standalone] });
    }
    next.calendars[1] = calendar(standalone, [b, d]);
  },
  "a down calendar": ({ next }) => { next.calendars[0].health = "down"; },
  "missing prior policy evidence": ({ previous }) => { delete previous.calendars[0].policy; },
  "a changed retained capacity": ({ next }) => { next.calendars[0].policy!.capacities[2] = 4; },
  "an unknown form bound to the calendar in both reads": ({ previous, next }) => {
    for (const catalog of [previous, next]) catalog.calendars[0].policy!.formId = "frm_unknown";
  },
  "a changed assignment policy": ({ next }) => { next.calendars[0].policy!.assignment = "priority"; },
  "a changed calendar form binding": ({ next }) => { next.calendars[0].policy!.formId = null; },
  "a changed buffer before": ({ next }) => { next.calendars[0].policy!.bufferBefore += 5; },
  "a changed buffer after": ({ next }) => { next.calendars[0].policy!.bufferAfter += 5; },
  "a changed minimum notice": ({ next }) => { next.calendars[0].policy!.minimumNotice += 60; },
  "a changed booking window": ({ next }) => { next.calendars[0].policy!.windowDays += 7; },
  "a changed form version": ({ next }) => { next.forms[0].updatedAt = "2026-01-02T00:00:00Z"; },
  "a changed public link with the same form version": ({ next }) => {
    next.forms[0].url = "https://calvana.com/book/fixture/edited";
  },
  "a changed question with the same form version": ({ next }) => { next.forms[0].questions[0].required = false; },
  "a changed form route": ({ next }) => { next.forms[0].calendars.push(standalone); },
  "a simultaneous duration change on a calendar outside every form": ({ next }) => { next.calendars[1].duration = 45; },
};

it.each(Object.entries(manualCases))("requires approval for a roster addition with %s", (_, change) => {
  const observed = fixture();
  change(observed);
  const { previous, next, setup, people } = observed;
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});

it.each(["capacity_weighted", "priority"])("recognizes an unchanged %s assignment rule", (assignment) => {
  const { previous, next, setup, people } = fixture();
  previous.calendars[0].policy!.assignment = next.calendars[0].policy!.assignment = assignment;
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "candidate", calendarIds: [shared] });
});

it("keeps unknown assignment rules on manual review", () => {
  const { previous, next, setup, people } = fixture();
  previous.calendars[0].policy!.assignment = next.calendars[0].policy!.assignment = "custom";
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});

it("ignores a host reorder with aligned capacities", () => {
  const { previous, next, setup, people } = fixture([a, c], [c, a]);
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "same" });
});

it("requires manual approval when one of two changed calendars is unsafe", () => {
  const { previous, next, setup, people } = fixture();
  next.calendars[1] = calendar(standalone, [b, d]);
  next.calendars[0].health = "checking";
  next.members[3].pickable = false;
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});

it("does not change a dedicated destination that also has a program route", () => {
  const { previous, next, setup, people } = fixture([a], [b]);
  for (const source of [previous, next]) source.forms.push({ ...source.forms[0], id: "frm_dedicated" });
  setup.forms.push({ ...setup.forms[0], formId: "frm_dedicated", purpose: "personal" });
  expect(classifyRoster(previous, next, setup, people)).toEqual({ kind: "manual" });
});
