import { expect, it } from "vitest";
import { formChange } from "../../convex/calvana/catalog";
import type { Catalog } from "../../convex/calvana/schema";
import { setupLabel, setupScope } from "./calvana-setup";

it("distinguishes same-name destinations even when a refresh replaces the original calendar", () => {
  const a = { id: "cal_a", name: "Discovery" };
  const b = { id: "cal_b", name: "Discovery" };
  expect(setupLabel(a, [a], [a])).toBe("Discovery");
  expect(setupLabel(a, [a], [b])).toContain(a.id);
  expect(setupLabel(b, [a], [b])).toContain(b.id);
  expect(setupLabel(b, [a, b], [a, b])).toContain(b.id);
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
