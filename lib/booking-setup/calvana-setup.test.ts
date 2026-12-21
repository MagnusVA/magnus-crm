import { describe, expect, it } from "vitest";
import { calendarChange, formChange } from "../../convex/calvana/catalog";
import type { Catalog, Mappings } from "../../convex/calvana/schema";
import {
  applyDirect,
  calendarCounts,
  calendarState,
  directEligible,
  setupLabel,
  setupScope,
  unavailableAssignments,
} from "./calvana-setup";

it("distinguishes same-name destinations even when a refresh replaces the original calendar", () => {
  const a = { id: "cal_a", name: "Discovery" };
  const b = { id: "cal_b", name: "Discovery" };
  expect(setupLabel(a, [a], [a])).toBe("Discovery");
  expect(setupLabel(a, [a], [b])).toContain(a.id);
  expect(setupLabel(b, [a], [b])).toContain(b.id);
  expect(setupLabel(b, [a, b], [a, b])).toContain(b.id);
});

it("offers an explicit repair for vanished assignments and leaves valid Direct and team choices intact", () => {
  const draft: Mappings = {
    analytics: true,
    forms: [
      { formId: "live", teamIds: ["team", "gone"] as never, shared: false, purpose: "routing", handleQuestion: "old" },
      { formId: "gone", teamIds: [], shared: true, purpose: "routing" },
    ],
    calendars: ["live", "gone"].map((calendarId) => ({ calendarId, programId: null })),
    hosts: ["live", "gone"].map((memberId) => ({ memberId, userId: memberId as never })),
  };
  const catalog: Catalog = {
    forms: [{ id: "live", name: "Live", live: true, updatedAt: "now", questions: [], calendars: ["live"] }],
    calendars: [{ id: "live", name: "Live", active: true, hosts: ["live"], duration: 30 }],
    members: [{ id: "live", name: "Jo", email: "jo@example.org", active: true, pickable: true, takesCalls: true }],
  };
  const people = { teams: [{ id: "team" }], closers: [{ id: "live" }] };
  const { removed, repaired } = unavailableAssignments(draft, catalog, people);
  expect(removed).toHaveLength(5);
  expect(draft.forms[0].teamIds).toHaveLength(2);
  expect(repaired).toEqual({
    analytics: true,
    forms: [{ formId: "live", teamIds: ["team"], shared: false, purpose: "routing" }],
    calendars: [draft.calendars[0]],
    hosts: [draft.hosts[0]],
  });
  expect(unavailableAssignments(repaired, catalog, people).removed).toEqual([]);
  const changed = structuredClone(catalog);
  changed.calendars[0].hosts = ["other"];
  expect(calendarChange(catalog, changed, "live")).toBe("Hosts changed");
  changed.calendars[0].active = false;
  expect(calendarChange(catalog, changed, "live")).toBe("Calendar disabled");
});

it("shows each destination and host once, only for the forms in the current draft", () => {
  const catalog = {
    forms: [
      { id: "sales", calendars: ["a", "b"] },
      { id: "personal", calendars: ["b"] },
      { id: "other", calendars: ["c"] },
    ],
    calendars: [
      { id: "a", hosts: ["lee", "sam"] },
      { id: "b", hosts: ["sam"] },
      { id: "c", hosts: ["alex"] },
    ],
  };
  const selected = [{ formId: "sales" }, { formId: "personal" }];
  const scope = setupScope(catalog, selected);
  expect([...scope.calendarIds]).toEqual(["a", "b"]);
  expect([...scope.memberIds]).toEqual(["lee", "sam"]);
  const remaining = setupScope(catalog, selected.slice(1));
  expect([...remaining.calendarIds]).toEqual(["b"]);
  expect([...remaining.memberIds]).toEqual(["sam"]);
  expect(setupScope(catalog, []).memberIds.size).toBe(0);
});

it("identifies the rerouted form even when the same calendars and hosts are still in use", () => {
  const form = { name: "Booking", live: true, updatedAt: "today", questions: [] };
  const before: Catalog = {
    members: [],
    calendars: ["sales", "renewals"].map((id) => ({ id, name: id, active: true, duration: 30, hosts: [id] })),
    forms: [
      { ...form, id: "intro", calendars: ["sales"] },
      { ...form, id: "all", calendars: ["sales", "renewals"] },
    ],
  };
  const selected = before.forms.map(({ id }) => ({ formId: id }));
  const next = structuredClone(before);
  const changes = () => selected.map(({ formId }) => formChange(before, next, formId));
  expect(changes()).toEqual([null, null]);
  next.forms[0].calendars = ["renewals"];
  expect(setupScope(next, selected)).toEqual(setupScope(before, selected));
  expect(changes()).toEqual(["Calendars changed", null]);
  next.calendars[1].hosts = ["new-host"];
  expect(changes()).toEqual(["Calendars changed", "Hosts changed"]);
});

describe("Direct calendars", () => {
  const programs = new Set(["prog_a"]);
  const cal = (id: string, hosts: string[], active = true) => ({ id, hosts, active });

  it("tells Direct apart from unconfigured and never infers it", () => {
    const one = cal("one", ["lee"]);
    const two = cal("two", ["lee", "sam"]);
    expect(calendarState(one, undefined, programs)).toBe("unset");
    expect(calendarState(one, { programId: null }, programs)).toBe("direct");
    expect(calendarState(one, { programId: "prog_a" as never }, programs)).toBe("program");
    expect(calendarState(one, { programId: "archived" as never }, programs)).toBe("unset");
    // Direct needs one host. A calendar that gained a host needs a decision again.
    expect(calendarState(two, { programId: null }, programs)).toBe("unset");
  });

  it("bulk Direct fills only chosen, active, one-host calendars without a row", () => {
    const calendars = [
      cal("fixed", ["lee"]),
      cal("archived", ["lee"]),
      cal("direct", ["sam"]),
      cal("open", ["sam"]),
      cal("other", ["alex"]),
      cal("shared", ["lee", "sam"]),
      cal("off", ["lee"], false),
    ];
    const before = {
      calendars: [
        { calendarId: "fixed", programId: "prog_a" as never },
        { calendarId: "archived", programId: "gone" as never },
        { calendarId: "direct", programId: null },
      ],
    };
    const after = applyDirect(before, calendars, ["fixed", "archived", "direct", "open", "shared", "off"]);
    expect(after.calendars.slice(0, 3)).toEqual(before.calendars);
    expect(after.calendars.slice(3)).toEqual([{ calendarId: "open", programId: null }]);
    expect(calendars.filter((c) => directEligible(c, after.calendars)).map((c) => c.id)).toEqual(["other"]);
    expect(applyDirect(after, calendars, ["shared", "fixed"])).toBe(after);
    expect(calendarCounts(calendars, after.calendars, programs)).toEqual({ program: 1, direct: 2, unset: 4 });
    expect(calendarCounts(calendars, after.calendars, programs, new Set(["fixed", "open"]))).toEqual({
      program: 1,
      direct: 1,
      unset: 0,
    });
  });

  it("matches the pilot shape: 16 one-host Direct among 28 active, 12 fixed incl. a one-host", () => {
    const fixed = Array.from({ length: 12 }, (_, i) => cal(`f${i}`, i === 0 ? ["lee"] : ["lee", "sam"]));
    const open = Array.from({ length: 16 }, (_, i) => cal(`d${i}`, [`h${i}`]));
    const all = [...fixed, ...open];
    const start = { calendars: fixed.map((c) => ({ calendarId: c.id, programId: "prog_a" as never })) };
    const eligible = all.filter((c) => directEligible(c, start.calendars));
    expect(eligible).toHaveLength(16);
    const done = applyDirect(start, all, all.map((c) => c.id));
    expect(calendarCounts(all, done.calendars, programs)).toEqual({ program: 12, direct: 16, unset: 0 });
  });
});
