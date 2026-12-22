import { z } from "zod";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { Catalog, Mappings } from "./schema";

type Read = (path: string, query?: Record<string, string | number | undefined>) => Promise<unknown>;
const list = z.object({
  data: z.array(z.unknown()),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});
const member = z.object({
  id: z.string().startsWith("mem_"),
  name: z.string(),
  email: z.string(),
  active: z.boolean(),
  takes_calls: z.boolean(),
  pickable: z.boolean(),
});
const calendar = z.object({
  id: z.string().startsWith("cal_"),
  name: z.string(),
  active: z.boolean(),
  hosts: z.array(z.object({ member: z.object({ id: z.string() }), cap: z.number().int().min(1).max(4).optional() })),
  health: z.object({ state: z.string() }).nullable(),
  duration_minutes: z.number().positive(),
  host_assignment: z.string().optional(),
  form_id: z.string().nullable().optional(),
  buffer_before_minutes: z.number().int().min(0).max(720).optional(),
  buffer_after_minutes: z.number().int().min(0).max(720).optional(),
  minimum_notice_minutes: z.number().int().nonnegative().optional(),
  booking_window_days: z.number().int().min(1).max(365).optional(),
});

function calendarSnapshot(c: z.infer<typeof calendar>): Catalog["calendars"][number] {
  const hosts = c.hosts.map((h) => h.member.id).sort();
  const caps = new Map(c.hosts.map((h) => [h.member.id, h.cap]));
  const capacities = hosts.map((id) => caps.get(id));
  const policy = c.host_assignment && c.form_id !== undefined && c.buffer_before_minutes !== undefined &&
    c.buffer_after_minutes !== undefined && c.minimum_notice_minutes !== undefined && c.booking_window_days !== undefined &&
    caps.size === hosts.length && capacities.every((cap) => cap !== undefined)
    ? {
      assignment: c.host_assignment, formId: c.form_id, bufferBefore: c.buffer_before_minutes,
      bufferAfter: c.buffer_after_minutes, minimumNotice: c.minimum_notice_minutes,
      windowDays: c.booking_window_days, capacities,
    } : undefined;
  return {
    id: c.id, name: c.name, active: c.active, health: c.health?.state,
    duration: c.duration_minutes, hosts, ...(policy ? { policy } : {}),
  };
}
const form = z.object({
  id: z.string().startsWith("frm_"),
  name: z.string(),
  booking_link: z.string(),
  live: z.boolean(),
  calendar_ids: z.array(z.string()),
  updated_at: z.string(),
  questions: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      type: z.string(),
      required: z.boolean(),
      options: z.array(z.string()),
      contact_field: z.string(),
      prefill_key: z.string().optional(),
    }),
  ),
});

async function pages<T>(
  read: Read, path: string, schema: z.ZodType<T>, seen?: (rows: T[], complete: boolean) => void,
) {
  const rows: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = list.parse(await read(path, { cursor, limit: 100 }));
    let complete = false;
    try {
      for (const row of page.data) rows.push(schema.parse(row));
      complete = !page.has_more;
    } finally {
      if (complete || rows.length) seen?.(rows, complete);
    }
    if (!page.has_more) return rows;
    if (!page.next_cursor || page.next_cursor === cursor) break;
    cursor = page.next_cursor;
  }
  throw new ConvexError("Calvana returned an incomplete catalog. Try refreshing again.");
}

export function hostedLink(value: string, prefills: ReadonlySet<string> = new Set()): string | undefined {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if (
    url.origin !== "https://calvana.com" ||
    url.username ||
    url.password ||
    !/^\/book\/[^/]+\/[^/]+\/?$/.test(url.pathname)
  )
    return;
  // Keep the approved form's routing settings. A link may arrive with tags
  // already attached. Strip every spelling before the portal adds its own.
  for (const key of [...url.searchParams.keys()]) {
    if (
      prefills.has(key.toLowerCase()) ||
      /^(utm_(source|medium|campaign|term|content)|email|phone|phone_number|tel|name|first_name|last_name)$/i.test(
        key,
      )
    ) {
      url.searchParams.delete(key);
    }
  }
  return url.origin + url.pathname + url.search;
}

// These observations can only restrict access. Missing rows on a partial
// list say nothing about removals. Only readCatalog can publish a full list.
type CatalogProgress = {
  calendars: (rows: Catalog["calendars"], complete: boolean) => void;
  forms: (rows: Catalog["forms"], complete: boolean) => void;
};

async function lists(read: Read, onFailure?: (error: unknown) => void, progress?: CatalogProgress) {
  const requests = [
    pages(read, "/members", member),
    pages(read, "/calendars", calendar, progress &&
      ((rows, complete) => progress.calendars(rows.map(calendarSnapshot), complete))),
    pages(read, "/forms", form, progress &&
      ((rows, complete) => progress.forms(rows.map(formSnapshot), complete))),
  ] as const;
  if (!onFailure) return Promise.all(requests);
  // Report each failure to the refresh as it happens. Let the other lists
  // settle so a timeout cannot hide a provider denial.
  const report = (error: unknown): never => {
    onFailure(error);
    throw error;
  };
  const [members, calendars, forms] = await Promise.allSettled([
    requests[0].catch(report), requests[1].catch(report), requests[2].catch(report),
  ]);
  if (members.status === "rejected") throw members.reason;
  if (calendars.status === "rejected") throw calendars.reason;
  if (forms.status === "rejected") throw forms.reason;
  return [members.value, calendars.value, forms.value] as const;
}

function formSnapshot(f: z.infer<typeof form>): Catalog["forms"][number] {
  const prefills = new Set(
    f.questions.flatMap((q) => (q.prefill_key ? [q.prefill_key.toLowerCase()] : [])),
  );
  return {
    id: f.id,
    name: f.name,
    live: f.live,
    url: hostedLink(f.booking_link, prefills),
    calendars: f.calendar_ids.sort(),
    updatedAt: f.updated_at,
    questions: f.questions.map((q) => ({
      id: q.id,
      text: q.text,
      type: q.type,
      required: q.required,
      options: q.options,
      contact: q.contact_field,
    })),
  };
}

export async function readCatalogForms(read: Read, snapshot: Catalog) {
  const forms = (await pages(read, "/forms", form)).map(formSnapshot);
  return boundedCatalog({ ...snapshot, forms }).forms;
}

export function supportedAssignment(assignment?: string) {
  return assignment === "round_robin" || assignment === "capacity_weighted" || assignment === "priority";
}

export async function readCatalog(
  read: Read, onFailure?: (error: unknown) => void, progress?: CatalogProgress,
): Promise<Catalog> {
  const [members, calendars, forms] = await lists(read, onFailure, progress);
  const snapshot: Catalog = {
    members: members.map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      active: m.active,
      takesCalls: m.takes_calls,
      pickable: m.pickable,
    })),
    calendars: calendars.map(calendarSnapshot),
    forms: forms.map(formSnapshot),
  };
  return boundedCatalog(snapshot);
}

function boundedCatalog(snapshot: Catalog) {
  if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > 580_000) {
    throw new ConvexError("The Calvana catalog exceeds the workspace setup limit.");
  }
  return snapshot;
}

type Reader = Pick<QueryCtx, "db">;
export async function roster(ctx: Reader, tenantId: Id<"tenants">) {
  const [staff, programs, teams] = await Promise.all([
    ctx.db
      .query("users")
      .withIndex("by_tenantId_and_isActive", (q) => q.eq("tenantId", tenantId).eq("isActive", true))
      .take(1000),
    ctx.db
      .query("tenantPrograms")
      .withIndex("by_tenantId_and_archivedAt", (q) => q.eq("tenantId", tenantId).eq("archivedAt", undefined))
      .take(500),
    ctx.db
      .query("attributionTeams")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
      .take(500),
  ]);
  return {
    closers: staff
      .filter((u) => u.role === "closer" && !u.deletedAt)
      .map((u) => ({
        id: u._id,
        name: u.fullName || u.email,
        email: u.email,
        pending: u.invitationStatus === "pending",
      })),
    programs: programs.map((p) => ({ id: p._id, name: p.name, linkCode: p.linkCode })),
    teams: teams
      .filter((t) => t.isActive)
      .map((t) => ({
        id: t._id,
        name: t.displayName,
        shared: t.usesSharedEventTypes !== false,
      })),
  };
}
export type Roster = Awaited<ReturnType<typeof roster>>;

function unique(keys: string[]) {
  return new Set(keys).size === keys.length;
}

// Mapping identity is the immutable workspace member ID. Email is only a
// suggestion in the editor. Pending invitees can be reserved but can't book.
export function validateMappings(catalog: Catalog, setup: Mappings, people: Roster) {
  const { hosts, calendars, forms } = setup;
  if (
    !unique(hosts.map((h) => h.memberId)) ||
    !unique(hosts.map((h) => h.userId)) ||
    !unique(calendars.map((c) => c.calendarId)) ||
    !unique(forms.map((f) => f.formId))
  ) {
    throw new ConvexError("Choose one closer per member and one assignment per calendar.");
  }
  for (const h of hosts) {
    if (
      !catalog.members.some((m) => m.id === h.memberId && m.active && m.takesCalls) ||
      !people.closers.some((c) => c.id === h.userId)
    ) {
      throw new ConvexError("Choose an active Calvana member and a closer in this workspace.");
    }
  }
  for (const c of calendars) {
    const cal = catalog.calendars.find((row) => row.id === c.calendarId && row.active);
    if (c.programId === null && cal?.hosts.length !== 1) {
      throw new ConvexError("Direct calls need an active calendar with exactly one host.");
    }
    if (!cal || (c.programId !== null && !people.programs.some((p) => p.id === c.programId))) {
      throw new ConvexError("Choose an active calendar and a program in this workspace.");
    }
  }
  for (const f of forms) {
    const entry = catalog.forms.find((row) => row.id === f.formId);
    if (
      !entry ||
      !unique(f.teamIds) ||
      f.teamIds.some((id) => !people.teams.some((t) => t.id === id)) ||
      (f.handleQuestion && !entry.questions.some((q) => q.id === f.handleQuestion && q.type === "text"))
    ) {
      throw new ConvexError("Choose a form, a text question and teams from this workspace.");
    }
  }
}

export function routeIssue(
  catalog: Catalog,
  setup: Mappings,
  people: Roster,
  route: Mappings["forms"][number],
): string | null {
  const form = catalog.forms.find((f) => f.id === route.formId);
  if (!form?.live || !form.url || !form.calendars.length)
    return "Publish a form with a booking link and destinations.";
  const programs = new Set<string | null>();
  const hosts = new Set<string>();
  for (const id of form.calendars) {
    const cal = catalog.calendars.find((c) => c.id === id);
    const programId = setup.calendars.find((c) => c.calendarId === id)?.programId;
    const program = people.programs.find((p) => p.id === programId);
    if (
      !cal?.active ||
      !cal.hosts.length ||
      (cal.health && !["operational", "no_availability"].includes(cal.health))
    ) {
      return "Check calendar health and host coverage for " + (cal?.name ?? "a destination") + ".";
    }
    if (programId === null) {
      if (cal.hosts.length !== 1) return "Direct calls need exactly one host on " + cal.name + ".";
      if (route.purpose === "program") return "A one-program form cannot include a Direct calendar.";
      programs.add(null);
    } else {
      if (!program) return "Choose a program for " + cal.name + ".";
      if (route.purpose === "personal" && !program.linkCode) return "Add a link code to " + program.name + ".";
      programs.add(program.id);
    }
    for (const host of cal.hosts) {
      const member = catalog.members.find((m) => m.id === host);
      const mapping = setup.hosts.find((h) => h.memberId === host);
      if (
        !member?.active ||
        !member.takesCalls ||
        !member.pickable ||
        !people.closers.some((c) => c.id === mapping?.userId && !c.pending)
      ) {
        return "Connect every available host on " + cal.name + " to an active closer.";
      }
      hosts.add(host);
    }
  }
  if (route.purpose !== "routing" && programs.size !== 1) {
    return programs.has(null)
      ? "Use one fixed program or only Direct calendars for this link."
      : "This link must lead to one program.";
  }
  if ((route.purpose === "personal" || route.purpose === "return") && hosts.size !== 1) {
    return "Use a dedicated form that always books the same closer.";
  }
  if (route.purpose !== "return" && !route.shared && !route.teamIds.length) {
    return "Choose at least one team or share this form.";
  }
  return null;
}

export function calendarChange(previous: Catalog, next: Catalog, calendarId: string) {
  const a = previous.calendars.find((c) => c.id === calendarId);
  const b = next.calendars.find((c) => c.id === calendarId);
  if (!a || !b) return a === b ? null : b ? "New calendar" : "Calendar unavailable";
  if (a.active !== b.active) return b.active ? "Calendar enabled" : "Calendar disabled";
  return a.hosts.join() === b.hosts.join() ? null : "Hosts changed";
}

export function formChange(previous: Catalog, next: Catalog, formId: string) {
  const a = previous.forms.find((f) => f.id === formId);
  const b = next.forms.find((f) => f.id === formId);
  if (!a || !b) return b ? "New form" : "Form unavailable";
  if (a.calendars.join() !== b.calendars.join()) return "Calendars changed";
  for (const id of a.calendars) {
    const change = calendarChange(previous, next, id);
    if (change) return change;
  }
  if (a.live !== b.live) return b.live ? "Published" : "Unpublished";
  if (a.url !== b.url) return "Booking link changed";
  return a.updatedAt !== b.updatedAt ? "Form edited" : null;
}

export function needsApproval(old: Doc<"calvanaConnections">, next: Catalog) {
  // Calendar bookings may arrive without a form.
  return !!old.mappings && (
    old.mappings.forms.some(({ formId }) => formChange(old.catalog, next, formId)) ||
    old.mappings.calendars.some(({ calendarId }) => calendarChange(old.catalog, next, calendarId))
  );
}

export const CATALOG_REFRESH_INTERVAL = 10 * 60_000;
export const CATALOG_TTL = 20 * 60_000;
export function approved(conn: Doc<"calvanaConnections"> | null, now = Date.now()) {
  return (
    !!conn?.verifiedAt &&
    !!conn.approvedAt &&
    !!conn.mappings &&
    !conn.error &&
    conn.checkedAt >= now - CATALOG_TTL
  );
}
