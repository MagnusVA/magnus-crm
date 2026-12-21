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
