import { routeIssue } from "@/convex/calvana/catalog";
import type { Mappings } from "@/convex/calvana/schema";
import { calendarState, setupLabel, setupScope } from "@/lib/booking-setup/calvana-setup";
import type { ProviderStatus } from "../providers/booking-provider-card";

export type SetupStep = 0 | 1 | 2 | 3;
export type EditSetup = (step: SetupStep, trigger: HTMLButtonElement) => void;
export type Connection = NonNullable<ProviderStatus["calvana"]>;
export type CalvanaModel = ReturnType<typeof calvanaModel>;

const EMPTY: Mappings = { forms: [], calendars: [], hosts: [], analytics: false };
export const PURPOSE = {
  routing: "Booking portal",
  program: "One program",
  personal: "Personal link",
  return: "Return link",
} as const;

// Show the same blockers as the wizard and the server. A missing record is
// a gap in setup. A Direct assignment is a completed routing decision.
export function calvanaModel(conn: Connection, people: ProviderStatus["people"]) {
  const { catalog } = conn;
  const setup = conn.mappings ?? EMPTY;
  const scope = setupScope(catalog, setup.forms);
  const programs = new Map(people.programs.map((p) => [p.id, p]));
  const ids = new Set<string>(programs.keys());
  const members = new Map(catalog.members.map((m) => [m.id, m]));
  const users = new Map(people.closers.map((u) => [u.id, u]));
  const hosts = new Map(setup.hosts.map((h) => [h.memberId, users.get(h.userId)]));
  const assignments = new Map(setup.calendars.map((a) => [a.calendarId, a]));
  const configured = new Map(setup.forms.map((r) => [r.formId, r]));
  const calendars = catalog.calendars.map((cal) => {
    const row = assignments.get(cal.id);
    const state = calendarState(cal, row, ids);
    const program = row?.programId ? programs.get(row.programId) : undefined;
    return {
      ...cal, state, program,
      label: setupLabel(cal, [], catalog.calendars),
      included: scope.calendarIds.has(cal.id),
      hostsLabel: cal.hosts.map((id) => members.get(id)?.name ?? "Unavailable").join(", "),
    };
  });
  const forms = catalog.forms.map((form) => {
    const route = configured.get(form.id);
    const destinations = calendars.filter((c) => form.calendars.includes(c.id));
    const direct = destinations.filter((c) => c.state === "direct").length;
    const fixed = destinations.filter((c) => c.state === "program").length;
    const issue = route && routeIssue(catalog, setup, people, route);
    const teams = route && route.purpose !== "return"
      ? people.teams.filter((t) => route.teamIds.includes(t.id) || (route.shared && t.shared))
      : [];
    return {
      ...form, route, destinations, direct, fixed, issue, teams,
      label: setupLabel(form, [], catalog.forms),
      missing: form.calendars.length - direct - fixed,
    };
  });
  const selected = forms.filter((f) => f.route);
  const hostRows = [...new Set([...scope.memberIds, ...hosts.keys(), ...catalog.members.filter((m) => m.active && m.takesCalls).map((m) => m.id)])].map((id) => {
    const member = members.get(id);
    const closer = hosts.get(id);
    const ready = !!(member?.active && member.takesCalls && member.pickable && closer && !closer.pending);
    const destinations = calendars.filter((c) => c.included && c.hosts.includes(id));
    const dedicated = selected.filter((f) => (f.route?.purpose === "personal" || f.route?.purpose === "return") &&
      f.destinations.length && f.destinations.every((cal) => cal.hosts.length === 1 && cal.hosts[0] === id));
    return {
      id, member, closer, ready, destinations, dedicated, included: scope.memberIds.has(id),
      name: member ? setupLabel(member, [], catalog.members) : "Unavailable host",
    };
  });
  const missingHosts = hostRows.filter((h) => h.included && !h.ready).length;
  const assigned = calendars.filter((c) => c.included && c.active && c.state !== "unset");
  const missingCalendars = scope.calendarIds.size - assigned.length;
  const nextStep: SetupStep = !selected.length ? 0 : missingCalendars ? 1 : missingHosts ? 2 :
    selected.some((f) => f.issue) ? 0 : 3;
  return {
    forms, selected, calendars, hostRows, missingCalendars, missingHosts, nextStep,
    portal: selected.filter((f) => f.route?.purpose !== "return"),
    total: scope.calendarIds.size,
    assigned: assigned.length,
    direct: assigned.filter((c) => c.state === "direct").length,
    requiredHosts: scope.memberIds.size,
  };
}
