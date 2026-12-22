import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "../lib/secretBox";
import { canonical } from "./cancellation";
import { routeIssue, supportedAssignment, validateMappings, type Roster } from "./catalog";
import { samePool } from "./rosterHistory";
import type { Catalog, Mappings } from "./schema";

type Calendar = Catalog["calendars"][number];
type Comparison = { kind: "same" | "manual" } |
  { kind: "candidate" | "defer"; calendarIds: string[] };

const manual = { kind: "manual" } as const;
const temporaryHealth = new Set(["checking", "degraded"]);

function unique(ids: string[]) {
  return ids.every(Boolean) && new Set(ids).size === ids.length;
}

// The refresh action takes this fingerprint before its first provider read.
// Exclude polling cursors, credentials and unrelated booking activity.
export function inspectionStamp(conn: Doc<"calvanaConnections">) {
  return sha256Hex(canonical({
    id: conn._id, workspace: conn.workspaceId, generation: conn.generation, timezone: conn.timezone,
    verifiedAt: conn.verifiedAt, checkedAt: conn.checkedAt, lastGood: conn.lastGoodCatalogAt,
    error: conn.error, approvedAt: conn.approvedAt, approvedBy: conn.approvedBy,
    rosterAt: conn.rosterAt, pending: conn.rosterPending, mappings: conn.mappings, catalog: conn.catalog,
  }));
}

// Both reads use the same normalized form shape. Ignore page order only.
export function sameForms(a: Catalog["forms"], b: Catalog["forms"], setup: Mappings) {
  if (!unique(a.map((f) => f.id)) || !unique(b.map((f) => f.id))) return false;
  // An unselected form may start or stop routing to a mapped calendar
  // between reads. A null form binding is safe only with stable evidence.
  const mapped = new Set(setup.calendars.map((c) => c.calendarId));
  const targets = (forms: Catalog["forms"]) => forms.flatMap((form) =>
    form.live ? form.calendars.filter((id) => mapped.has(id)).map((id) => canonical([form.id, id])) : [],
  ).sort();
  if (canonical(targets(a)) !== canonical(targets(b))) return false;
  const prior = new Map(a.map((form) => [form.id, form]));
  const next = new Map(b.map((form) => [form.id, form]));
  return setup.forms.every(({ formId }) => {
    const form = prior.get(formId);
    return !!form && unique(form.calendars) && canonical(form) === canonical(next.get(formId));
  });
}

function policy(calendar: Calendar) {
  const p = calendar.policy;
  if (!p || p.capacities.length !== calendar.hosts.length ||
      !p.capacities.every((n) => Number.isInteger(n) && n >= 1 && n <= 4)) return;
  return {
    settings: canonical({ ...calendar, hosts: undefined, health: undefined, policy: { ...p, capacities: undefined } }),
    caps: new Map(calendar.hosts.map((id, i) => [id, p.capacities[i]])),
  };
}

// Compare the full routing data. formChange reports the first difference,
// so a host addition there can conceal a simultaneous edit to the form.
export function rosterCandidates(
  previous: Catalog, next: Catalog, setup: Mappings, pending: string[] = [],
): Comparison {
  if (!unique(setup.forms.map((f) => f.formId)) || !unique(setup.calendars.map((c) => c.calendarId)) ||
      !unique(setup.hosts.map((h) => h.memberId)) || !unique(setup.hosts.map((h) => h.userId)) ||
      !unique(previous.calendars.map((c) => c.id)) || !unique(next.calendars.map((c) => c.id)) ||
      !unique(previous.members.map((m) => m.id)) || !unique(next.members.map((m) => m.id)) ||
      !sameForms(previous.forms, next.forms, setup)) return manual;

  const selected = new Set(setup.forms.map((f) => f.formId));
  const mapped = new Map(setup.calendars.map((c) => [c.calendarId, c.programId]));
  const calendars = new Set(mapped.keys());
  for (const form of previous.forms) {
    if (selected.has(form.id)) for (const id of form.calendars) calendars.add(id);
  }
  if (!unique(pending) || pending.some((id) => !calendars.has(id))) return manual;
  const before = new Map(previous.calendars.map((c) => [c.id, c]));
  const after = new Map(next.calendars.map((c) => [c.id, c]));
  const mappedHosts = new Set(setup.hosts.map((h) => h.memberId));
  const changed = new Set(pending);
  for (const id of calendars) {
    const a = before.get(id);
    const b = after.get(id);
    if (!a || !b || !unique(a.hosts) || !unique(b.hosts)) return manual;
    const old = policy(a);
    const current = policy(b);
    if (!old || !current || old.settings !== current.settings) return manual;
    for (const [host, cap] of old.caps) {
      if (current.caps.has(host) && current.caps.get(host) !== cap) return manual;
    }
    if (!changed.has(id) && (samePool(a.hosts, b.hosts) || (!a.hosts.length && !b.hosts.length))) continue;
    const bound = b.policy?.formId;
    if (bound !== null && (!bound || !selected.has(bound) ||
        !next.forms.some((form) => form.id === bound && form.calendars.includes(id)))) return manual;
    if (!mapped.get(id) || !b.active || !supportedAssignment(b.policy?.assignment) ||
        !a.hosts.length || !b.hosts.length || !a.hosts.every((h) => mappedHosts.has(h)) ||
        !b.hosts.every((h) => mappedHosts.has(h))) return manual;
    changed.add(id);
  }
  if (!changed.size) return { kind: "same" };
  return { kind: "candidate", calendarIds: [...changed].sort() };
}

export function classifyRoster(
  previous: Catalog, next: Catalog, setup: Mappings, people: Roster, pending: string[] = [],
): Comparison {
  const result = rosterCandidates(previous, next, setup, pending);
  if (result.kind !== "candidate") return result;
  const changed = new Set(result.calendarIds);
  const affected = new Set(changed);
  const formById = new Map(next.forms.map((f) => [f.id, f]));
  const forms = setup.forms.filter((f) => formById.get(f.formId)?.calendars.some((id) => changed.has(id)));
  for (const route of forms) {
    if (route.purpose !== "program" && route.purpose !== "routing") return manual;
    const form = formById.get(route.formId)!;
    if (!form.updatedAt || !Number.isFinite(Date.parse(form.updatedAt))) return manual;
    for (const id of form.calendars) affected.add(id);
  }
  const calendars = next.calendars.filter((c) => affected.has(c.id));
  const hosts = new Set(calendars.flatMap((c) => c.hosts));
  const members = new Map(next.members.map((m) => [m.id, m]));
  const users = new Map(setup.hosts.map((m) => [m.memberId, m.userId]));
  const eligible = new Set(people.closers.filter((c) => !c.pending).map((c) => c.id));
  for (const id of hosts) {
    const member = members.get(id);
    const closer = users.get(id);
    if (!member?.active || !member.takesCalls || !member.pickable || !closer || !eligible.has(closer)) return manual;
  }
  for (const calendar of calendars) {
    // Calvana reports no health when no live form books this calendar.
    if (calendar.health === undefined && calendar.policy?.formId === null &&
        !next.forms.some((f) => f.live && f.calendars.includes(calendar.id))) continue;
    if (!calendar.health || !["checking", "degraded", "operational", "no_availability"].includes(calendar.health))
      return manual;
  }
  // Temporary health blocks acceptance. Check every other condition first,
  // including the sibling destinations of every form using the new pool.
  let defer = false;
  const checked = { ...next, calendars: calendars.map((c) => {
    if (!c.health || !temporaryHealth.has(c.health)) return c;
    defer = true;
    return { ...c, health: undefined };
  }) };
  try {
    validateMappings(checked, {
      ...setup, forms, calendars: setup.calendars.filter((c) => affected.has(c.calendarId)),
      hosts: setup.hosts.filter((h) => hosts.has(h.memberId)),
    }, people);
  } catch (error) {
    if (error instanceof ConvexError) return manual;
    throw error;
  }
  if (forms.some((route) => routeIssue(checked, setup, people, route))) return manual;
  return defer ? { kind: "defer", calendarIds: result.calendarIds } : result;
}
