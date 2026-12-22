import { z } from "zod";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { isRecord } from "../lib/payloadExtraction";
import { sha256Hex } from "../lib/secretBox";
import { request } from "./api";
import { CalvanaError } from "./client";
import type { CalvanaBooking } from "./events";

type Connection = Doc<"calvanaConnections">;
export const routeIssue = "Magnus couldn’t verify the original submission and its route. Check the booking again.";
const formIssue = "The live routing form doesn’t match the approved form. Refresh Calvana and check its destinations.";
const calendarIssue = "The live calendar doesn’t confirm the approved form and host list. Check its routing and health.";
const submissionIssue = "The booked submission doesn’t confirm this invitation, calendar and campaign. Check the original submission.";

function unique(ids: string[]) {
  return ids.length === new Set(ids).size && ids.every(Boolean);
}

// The signed invitation establishes the actual host. The submission establishes
// its destination. Require today's approved route separately on both passes.
function expectedRoute(conn: Connection, b: CalvanaBooking) {
  const form = conn.catalog.forms.find((f) => f.id === b.form?.id);
  const calendar = conn.catalog.calendars.find((c) => c.id === b.calendar?.id);
  const handle = conn.mappings?.forms.find((f) => f.formId === form?.id)?.handleQuestion;
  const q = form?.questions.find((question) => question.id === handle);
  if (!form?.live || !calendar?.active || conn.rosterPending?.calendarIds.includes(calendar.id) ||
      !q || !b.submissionId || !b.prospect || !b.host ||
      !b.channel || !b.setterId || !b.urlParams || !conn.approvedAt ||
      !unique(form.calendars) || !form.calendars.includes(calendar.id) ||
      !unique(form.questions.map((question) => question.id)) ||
      !unique(calendar.hosts) || !calendar.hosts.includes(b.host.id) ||
      (calendar.health !== "operational" && calendar.health !== "no_availability")) return;
  return {
    workspace: conn.workspaceId, approvedAt: conn.approvedAt, booking: b.id, prospect: b.prospect.id,
    submission: b.submissionId, host: b.host.id, form: form.id, kind: "routing", updated: form.updatedAt,
    destinations: [...form.calendars].sort(), question: q.id,
    definition: [q.text, q.type, q.required, q.options, q.contact],
    calendar: calendar.id, calendarForm: form.id, hosts: [...calendar.hosts].sort(),
    duration: calendar.duration, health: calendar.health,
  };
}

export async function expectedRouteDigest(conn: Connection, b: CalvanaBooking) {
  const route = expectedRoute(conn, b);
  return route && sha256Hex(JSON.stringify(route));
}

const resource = z.object({ id: z.string() });
const submission = z.object({
  object: z.literal("submission"), id: z.string(), status: z.literal("booked"), booking_id: z.string(),
  form: resource, prospect: resource, routed_calendar: resource, setter: resource, channel: z.string(),
  url_params: z.custom<Record<string, unknown>>(isRecord),
});
const form = z.object({
  object: z.literal("form"), id: z.string(), kind: z.literal("routing"), live: z.literal(true),
  updated_at: z.string(), calendar_ids: z.array(z.string()),
  questions: z.array(z.object({ id: z.string(), text: z.string(), type: z.string(), required: z.boolean(),
    options: z.array(z.string()), contact_field: z.string() })),
});
const calendar = z.object({
  object: z.literal("calendar"), id: z.string(), form_id: z.string(), active: z.literal(true),
  duration_minutes: z.number().positive(), health: z.object({ state: z.string() }),
  hosts: z.array(z.object({ member: resource })),
});

// Never carry the submission, its tracking or either resource's private links
// across the action boundary. Only an exact match yields a route digest.
export async function checkLegacyRoute(ctx: ActionCtx, conn: Connection, b: CalvanaBooking)
  : Promise<{ digest: string } | { issue: string }> {
  const expected = expectedRoute(conn, b);
  if (!expected) return { issue: routeIssue };
  const read = async (path: string) => {
    const item = await request(ctx, conn, path, { history: true, maxResponseBytes: 1024 * 1024 });
    if (!isRecord(item) || ("workspace_id" in item && item.workspace_id !== conn.workspaceId)) return;
    return item;
  };
  let issue = submissionIssue;
  try {
    const sub = submission.safeParse(await read("/submissions/" + expected.submission)).data;
    if (!sub || sub.id !== expected.submission || sub.booking_id !== b.id || sub.form.id !== expected.form ||
        sub.prospect.id !== expected.prospect || sub.routed_calendar.id !== expected.calendar ||
        sub.setter.id !== b.setterId || sub.channel !== b.channel || Object.keys(sub.url_params).length !== 3 ||
        Object.entries(b.urlParams!).some(([key, value]) => sub.url_params[key] !== value)) return { issue };

    issue = formIssue;
    const f = form.safeParse(await read("/forms/" + expected.form)).data;
    const question = f?.questions.find((q) => q.id === expected.question);
    if (!f || !question || !unique(f.questions.map((q) => q.id)) || f.id !== expected.form ||
        f.updated_at !== expected.updated || JSON.stringify(f.calendar_ids.sort()) !== JSON.stringify(expected.destinations) ||
        JSON.stringify([question.text, question.type, question.required, question.options, question.contact_field]) !==
          JSON.stringify(expected.definition)) return { issue };

    issue = calendarIssue;
    const c = calendar.safeParse(await read("/calendars/" + expected.calendar)).data;
    if (!c || c.id !== expected.calendar || c.form_id !== expected.calendarForm ||
        c.duration_minutes !== expected.duration || c.health.state !== expected.health ||
        JSON.stringify(c.hosts.map((h) => h.member.id).sort()) !== JSON.stringify(expected.hosts)) return { issue };
    return { digest: await sha256Hex(JSON.stringify(expected)) };
  } catch (error) {
    if (error instanceof CalvanaError && (error.status === 404 || error.code === "invalid_response")) return { issue };
    throw error;
  }
}
