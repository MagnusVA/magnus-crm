import type { Catalog, Mappings } from "../../convex/calvana/schema";

type Named = { id: string; name: string };

// A refresh can replace one object with another bearing the same display name.
export function setupLabel(item: Named, previous: Named[], current: Named[]) {
  const name = item.name.trim().toLowerCase();
  const duplicate = (other: Named) => other.id !== item.id && other.name.trim().toLowerCase() === name;
  return previous.some(duplicate) || current.some(duplicate) ? `${item.name} · ${item.id}` : item.name;
}

// Only the selected forms determine which assignments are required. Changing the
// view must never remove a saved mapping for a different calendar or member.
export function setupScope(
  catalog: {
    forms: Pick<Catalog["forms"][number], "id" | "calendars">[];
    calendars: Pick<Catalog["calendars"][number], "id" | "hosts">[];
  },
  selected: Pick<Mappings["forms"][number], "formId">[],
) {
  const formIds = new Set(selected.map((route) => route.formId));
  const calendarIds = new Set(catalog.forms.flatMap((form) => (formIds.has(form.id) ? form.calendars : [])));
  const memberIds = new Set(catalog.calendars.flatMap((cal) => (calendarIds.has(cal.id) ? cal.hosts : [])));
  return { calendarIds, memberIds };
}

// Removed records have no editable row. Offer an explicit draft repair so a
// deleted form, team or member cannot make the whole setup impossible to save.
export function unavailableAssignments(
  draft: Mappings,
  catalog: Catalog,
  people: { teams: { id: string }[]; closers: { id: string }[] },
) {
  const removed: string[] = [];
  const forms = draft.forms.flatMap((route) => {
    const form = catalog.forms.find((f) => f.id === route.formId);
    if (!form) {
      removed.push("Form · " + route.formId);
      return [];
    }
    const teamIds = route.teamIds.filter((id) => people.teams.some((team) => team.id === id));
    const handleQuestion = form.questions.find((q) => q.id === route.handleQuestion && q.type === "text")?.id;
    if (teamIds.length !== route.teamIds.length) removed.push(form.name + " · inactive team access");
    if (route.handleQuestion && !handleQuestion) removed.push(form.name + " · removed handle question");
    return [{ ...route, teamIds, handleQuestion }];
  });
  const calendars = draft.calendars.filter(({ calendarId }) => {
    const calendar = catalog.calendars.find((c) => c.id === calendarId);
    if (calendar?.active) return true;
    removed.push("Calendar · " + (calendar?.name ?? calendarId));
    return false;
  });
  const hosts = draft.hosts.filter(({ memberId, userId }) => {
    const member = catalog.members.find((m) => m.id === memberId);
    if (member?.active && member.takesCalls && people.closers.some((c) => c.id === userId)) return true;
    removed.push("Host · " + (member?.name ?? memberId));
    return false;
  });
  return { removed, repaired: { ...draft, forms, calendars, hosts } };
}

type CalendarRow = Mappings["calendars"][number];
type CalendarPick = Pick<Catalog["calendars"][number], "id" | "active" | "hosts">;

// "direct" exists only as an explicit null row on a one-host calendar. A missing
// row, an archived program, or Direct on a calendar that gained hosts all need setup.
export type CalendarState = "program" | "direct" | "unset";
export function calendarState(
  cal: Pick<CalendarPick, "hosts">,
  row: Pick<CalendarRow, "programId"> | undefined,
  programIds: ReadonlySet<string>,
): CalendarState {
  if (!row) return "unset";
  if (row.programId === null) return cal.hosts.length === 1 ? "direct" : "unset";
  return programIds.has(row.programId) ? "program" : "unset";
}

// Bulk Direct only fills calendars the admin has never configured. It never
// replaces a program choice, an archived program, or an existing Direct row.
export function directEligible(cal: CalendarPick, rows: Pick<CalendarRow, "calendarId">[]) {
  return cal.active && cal.hosts.length === 1 && !rows.some((r) => r.calendarId === cal.id);
}

export function applyDirect<M extends Pick<Mappings, "calendars">>(
  mappings: M,
  calendars: CalendarPick[],
  ids: Iterable<string>,
): M {
  const wanted = new Set(ids);
  const added = calendars
    .filter((cal) => wanted.has(cal.id) && directEligible(cal, mappings.calendars))
    .map((cal) => ({ calendarId: cal.id, programId: null }));
  return added.length ? { ...mappings, calendars: [...mappings.calendars, ...added] } : mappings;
}

export function calendarCounts(
  calendars: CalendarPick[],
  rows: CalendarRow[],
  programIds: ReadonlySet<string>,
  scope?: ReadonlySet<string>,
) {
  const counts = { program: 0, direct: 0, unset: 0 };
  for (const cal of calendars) {
    if (scope && !scope.has(cal.id)) continue;
    counts[calendarState(cal, rows.find((r) => r.calendarId === cal.id), programIds)]++;
  }
  return counts;
}
