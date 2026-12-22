import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { getCalvana } from "../lib/bookingProvider";
import { approved, roster, routeIssue, type Roster } from "./catalog";
import type { Catalog, Mappings } from "./schema";

type Reader = Pick<QueryCtx, "db">;

// Return URLs only to the issuing mutation. The public portal gets labels and
// the team allowlist so an old tab cannot distribute a stale booking address.
export async function formLinks(ctx: Reader, tenantId: Id<"tenants">) {
  const conn = await getCalvana(ctx, tenantId);
  if (!conn?.mappings || !approved(conn)) return [];
  return eligibleForms(conn.catalog, conn.mappings, await roster(ctx, tenantId), conn.rosterPending?.calendarIds);
}

export function eligibleForms(catalog: Catalog, mappings: Mappings, people: Roster, pending: string[] = []) {
  return mappings.forms.flatMap((route) => {
    if (routeIssue(catalog, mappings, people, route)) return [];
    const form = catalog.forms.find((f) => f.id === route.formId);
    if (!form?.url || form.calendars.some((id) => pending.includes(id))) return [];
    const programs = new Set(
      mappings.calendars.filter((c) => form.calendars.includes(c.calendarId)).map((c) => c.programId),
    );
    const program = programs.size === 1 ? people.programs.find((p) => programs.has(p.id)) : undefined;
    const cal = catalog.calendars.find((c) => c.id === form.calendars[0]);
    const host =
      route.purpose === "personal" || route.purpose === "return"
        ? mappings.hosts.find((h) => h.memberId === cal?.hosts[0])
        : undefined;
    return [
      {
        formId: form.id,
        name: form.name,
        url: form.url,
        purpose: route.purpose,
        hasDirect: programs.has(null),
        programs: people.programs.filter((p) => programs.has(p.id)),
        programId: program?.id,
        programName: program?.name,
        linkCode: program?.linkCode,
        hostId: host?.userId,
        hostName: people.closers.find((c) => c.id === host?.userId)?.name,
        teamIds: people.teams
          .filter((t) => route.teamIds.includes(t.id) || (route.shared && t.shared))
          .map((t) => t.id),
      },
    ];
  });
}

export function portalLabels(links: ReturnType<typeof eligibleForms>) {
  return links
    .filter((f) => f.purpose !== "return")
    .map(({ formId, name, purpose, programName, hostName, teamIds, hasDirect, programs }) => ({
      formId,
      name,
      purpose,
      programName,
      hostName,
      teamIds,
      ...(hasDirect ? { direct: programs.length === 0 ? "only" as const : "mixed" as const } : {}),
    }));
}

export async function portalForms(ctx: Reader, tenantId: Id<"tenants">) {
  return portalLabels(await formLinks(ctx, tenantId));
}

// A missing legacy program used to permit a single known return form.
// A Direct booking is an explicit choice and can only return via Direct.
export function matchesReturnProgram(deal: Doc<"opportunities">, programId: Id<"tenantPrograms"> | null) {
  if (deal.firstBookingProgramMappingStatus === "direct") return programId === null;
  return programId !== null && (!deal.firstBookingProgramId || deal.firstBookingProgramId === programId);
}

export async function returnForm(ctx: Reader, deal: Doc<"opportunities">, closerId: Id<"users">) {
  return uniqueReturnForm(await formLinks(ctx, deal.tenantId), deal, closerId);
}

export function uniqueReturnForm(
  links: Awaited<ReturnType<typeof formLinks>>,
  deal: Doc<"opportunities">,
  closerId: Id<"users">,
) {
  const forms = links.filter(
    (f) =>
      f.purpose === "return" &&
      f.hostId === closerId &&
      matchesReturnProgram(deal, f.programId ?? null),
  );
  return forms.length === 1 ? forms[0] : null;
}
