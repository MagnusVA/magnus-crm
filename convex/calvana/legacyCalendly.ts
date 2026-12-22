"use node";

import { z } from "zod";
import { internal } from "../_generated/api";
import { action, internalAction } from "../_generated/server";
import { normalizeEmail } from "../lib/normalization";
import { sha256Hex } from "../lib/secretBox";
import { requireIdentity } from "../requireIdentity";
import {
  grantIssue, legacyInvitation, legacyIssue, lookupTimeout, sameInvitationUris, sameTimePair, type LegacyProof,
} from "./legacyCancellation";
import type { InvitationRead, SelectionIssue } from "./sameTime";

const instant = z.iso.datetime({ offset: true }).transform(Date.parse);
const cancellation = z.object({ created_at: instant });
const canceledEvent = z.object({
  uri: z.string(), status: z.literal("canceled"), created_at: instant, start_time: instant, end_time: instant,
  event_memberships: z.array(z.object({ user: z.string() })).length(1),
  event_guests: z.array(z.never()).length(0),
  invitees_counter: z.object({ total: z.literal(1), active: z.literal(0), limit: z.literal(1) }),
  cancellation: cancellation.nullish(),
});
const listing = z.object({
  collection: z.array(z.object({ uri: z.string() })).max(20),
  pagination: z.object({ count: z.number(), next_page: z.null(), next_page_token: z.null().optional() }),
});
const canceledInvitee = z.object({
  uri: z.string(), event: z.string(), email: z.string(), status: z.literal("canceled"),
  rescheduled: z.literal(false), new_invitee: z.null(), old_invitee: z.null(), no_show: z.null(),
  created_at: instant, cancellation,
});
const api = "https://api.calendly.com";
type Result = { issue: string } | { proof: LegacyProof };

// A broken stream and invalid UTF-8 can both throw TypeError. Distinguish
// them where decoding happens, without retaining any provider text.
class InvalidResponse extends Error {}

// Each comparison has one deadline and byte limit across all its GETs.
function reader(token: string, reserve = 0) {
  let quota = Infinity;
  const signal = AbortSignal.timeout(lookupTimeout);
  let remaining = 512 * 1024;
  return async (url: string) => {
    if (reserve && quota <= reserve) throw 429;
    const response = await fetch(url, {
      method: "GET", redirect: "error", signal, headers: { authorization: "Bearer " + token },
    });
    if (!response.ok) throw response.status;
    if (reserve) {
      const left = response.headers.get("X-RateLimit-Remaining");
      quota = left === null ? quota - 1 : Number(left);
      if (Number.isNaN(quota)) quota = 0;
    }
    if (!response.body) throw new InvalidResponse();
    const reader = response.body.getReader();
    const text = new TextDecoder("utf-8", { fatal: true });
    let json = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (!done) remaining -= value.byteLength;
      if (remaining < 0) {
        await reader.cancel();
        throw new InvalidResponse();
      }
      try {
        if (done) return JSON.parse(json + text.decode());
        json += text.decode(value, { stream: true });
      } catch {
        throw new InvalidResponse();
      }
    }
  };
}

// The individual event endpoint doesn't report its organization. Prove
// ownership in the organization's event list before reading the invitee.
export const readCancellation = internalAction({
  args: { invitation: legacyInvitation },
  handler: async (ctx, { invitation: i }): Promise<Result> => {
    try {
      if (!sameInvitationUris(i.event, i.invitee)) return { issue: legacyIssue };
      const grant = await ctx.runQuery(internal.calvana.legacyCancellation.checkedGrant, { invitation: i });
      if (!grant) return { issue: grantIssue };
      const { binding, token } = grant;
      const get = reader(token);
      const query = new URLSearchParams({
        organization: i.organization, user: i.host, status: "canceled", count: "20",
        min_start_time: new Date(i.scheduledAt - 1000).toISOString(),
        max_start_time: new Date(i.scheduledAt + 1000).toISOString(),
      });
      const page = await get(api + "/scheduled_events?" + query);
      const { collection, pagination } = listing.parse(page);
      const matches = collection.flatMap((item, index) => item.uri === i.event ? [index] : []);
      if (pagination.count !== collection.length || matches.length !== 1)
        return { issue: "Calendly didn’t confirm the earlier event in this organization for the original closer." };
      const listed = canceledEvent.parse(page.collection[matches[0]]);
      const event = canceledEvent.parse((await get(i.event)).resource);
      if ([listed, event].some((item) => item.uri !== i.event || item.start_time !== i.scheduledAt ||
          item.end_time !== i.endAt || item.event_memberships[0].user !== i.host) ||
          listed.created_at !== event.created_at || listed.cancellation?.created_at !== event.cancellation?.created_at)
        return { issue: legacyIssue };
      const guest = canceledInvitee.parse((await get(i.invitee)).resource);
      const email = normalizeEmail(guest.email);
      const providerCanceledAt = guest.cancellation.created_at;
      const eventCanceledAt = event.cancellation?.created_at;
      const eventCreatedAt = event.created_at;
      const inviteeCreatedAt = guest.created_at;
      if (guest.uri !== i.invitee || guest.event !== i.event || !email || await sha256Hex(email) !== i.emailHash ||
          ![providerCanceledAt, eventCreatedAt, inviteeCreatedAt].every(Number.isFinite) ||
          providerCanceledAt > i.canceledAt || Math.max(eventCreatedAt, inviteeCreatedAt) >
            Math.min(providerCanceledAt, i.recordedAt) ||
          (eventCanceledAt !== undefined && (!Number.isFinite(eventCanceledAt) || eventCanceledAt > i.canceledAt ||
            eventCanceledAt < Math.max(eventCreatedAt, inviteeCreatedAt))))
        return { issue: legacyIssue };
      const final = await ctx.runQuery(internal.calvana.legacyCancellation.checkedGrant, { invitation: i });
      if (final?.binding !== binding) return { issue: grantIssue };
      return { proof: { binding, eventCreatedAt, inviteeCreatedAt, providerCanceledAt, eventCanceledAt } };
    } catch (error) {
      if (error === 401 || error === 403) return { issue: grantIssue };
      if (error === 404) return { issue: "Calendly couldn’t find the earlier event or invitation. Check its history." };
      if (error === 429) return { issue: "Calendly is busy. Check this booking again later." };
      return { issue: legacyIssue };
    }
  },
});

// The import proof above deliberately accepts only an already canceled
// invitation. An observation for two scheduled calls carries no such proof.
const status = z.enum(["active", "canceled"]);
const eventStatus = canceledEvent.extend({
  status,
  invitees_counter: canceledEvent.shape.invitees_counter.extend({ active: z.union([z.literal(0), z.literal(1)]) }),
});
const inviteeStatus = canceledInvitee.extend({
  status, rescheduled: z.boolean(), new_invitee: z.string().nullable(), cancellation: cancellation.nullish(),
});
const eventList = listing.extend({
  collection: z.array(z.looseObject({ uri: z.string(), status })).max(20),
});
type Status = "active" | "canceled" | "rescheduled";
type Step = "listing" | "event" | "invitee";
type ProviderIssue = Step | "notListed" | "disagreement" | "access" | "quota" | "missing" | "unavailable";
type Observation =
  | { status: Status; checkedAt: number }
  | { status: "unverified"; checkedAt: number; reason: SelectionIssue | ProviderIssue | "changed" };

async function compareInvitation(
  i: InvitationRead["invitation"], get: (step: Step, url: string) => Promise<unknown>,
): Promise<Status | "notListed" | "disagreement"> {
  if (!sameInvitationUris(i.event, i.invitee)) return "disagreement";
  const find = async (filter: "active" | "canceled") => {
    const query = new URLSearchParams({
      organization: i.organization, user: i.host, status: filter, count: "20",
      min_start_time: new Date(i.scheduledAt - 1000).toISOString(),
      max_start_time: new Date(i.scheduledAt + 1000).toISOString(),
    });
    const page = await get("listing", api + "/scheduled_events?" + query);
    const { collection, pagination } = eventList.parse(page);
    if (pagination.count !== collection.length || collection.some(item => item.status !== filter) ||
        new Set(collection.map(item => item.uri)).size !== collection.length)
      throw new InvalidResponse();
    const index = collection.findIndex(item => item.uri === i.event);
    if (index >= 0) return eventStatus.parse(collection[index]);
  };
  const listed = await find("active") ?? await find("canceled");
  if (!listed) return "notListed";
  if (listed.start_time !== i.scheduledAt || listed.end_time !== i.endAt ||
      listed.event_memberships[0].user !== i.host) return "disagreement";
  const { resource: event } = z.object({ resource: eventStatus }).parse(await get("event", i.event));
  const active = event.status === "active";
  if (listed.uri !== event.uri || listed.status !== event.status || listed.created_at !== event.created_at ||
      listed.start_time !== event.start_time || listed.end_time !== event.end_time ||
      listed.event_memberships[0].user !== event.event_memberships[0].user ||
      listed.invitees_counter.active !== event.invitees_counter.active ||
      listed.cancellation?.created_at !== event.cancellation?.created_at ||
      event.invitees_counter.active !== (active ? 1 : 0) || (active && event.cancellation)) return "disagreement";

  const { resource: guest } = z.object({ resource: inviteeStatus }).parse(await get("invitee", i.invitee));
  const email = normalizeEmail(guest.email);
  const created = Math.max(event.created_at, guest.created_at);
  if (!email || await sha256Hex(email) !== i.emailHash || guest.uri !== i.invitee ||
      guest.event !== i.event || guest.status !== event.status || !Number.isFinite(created) ||
      created > i.recordedAt || created > Date.now() || created >= i.bookedAt) return "disagreement";
  if (active) return !guest.cancellation && !guest.rescheduled && guest.new_invitee === null ? "active" : "disagreement";

  const canceledAt = guest.cancellation?.created_at;
  const now = Date.now();
  if (!canceledAt || !Number.isFinite(canceledAt) || canceledAt < created || canceledAt > now ||
      (event.cancellation && (!Number.isFinite(event.cancellation.created_at) ||
        event.cancellation.created_at < created || event.cancellation.created_at > now))) return "disagreement";
  if (!guest.rescheduled) return guest.new_invitee === null ? "canceled" : "disagreement";
  const next = guest.new_invitee;
  const parent = next?.split("/invitees/")[0];
  return next && parent && parent !== i.event && sameInvitationUris(parent, next) ? "rescheduled" : "disagreement";
}

async function observeInvitation({ invitation, token }: InvitationRead): Promise<Status | ProviderIssue> {
  let stage: Step = "listing";
  try {
    const get = reader(token, 5);
    return await compareInvitation(invitation, (step, url) => {
      stage = step;
      return get(url);
    });
  } catch (error) {
    if (error instanceof InvalidResponse || error instanceof z.ZodError) return stage;
    if (error === 401 || error === 403) return "access";
    if (error === 429) return "quota";
    if (error === 404 && stage !== "listing") return "missing";
    return "unavailable";
  }
}

export const checkSameTime = action({
  args: sameTimePair,
  handler: async (ctx, args): Promise<Observation> => {
    await requireIdentity(ctx);
    const query = internal.calvana.sameTime.source;
    const before = await ctx.runQuery(query, args);
    if (!before || "reason" in before)
      return { status: "unverified", reason: before?.reason ?? "selection", checkedAt: Date.now() };
    const result = await observeInvitation(before);
    const checkedAt = Date.now();
    const after = await ctx.runQuery(query, { ...args, recheck: true });
    if (!after || !("stamp" in after) || before.stamp !== after.stamp)
      return { status: "unverified", reason: "changed", checkedAt };
    return result === "active" || result === "canceled" || result === "rescheduled"
      ? { status: result, checkedAt }
      : { status: "unverified", reason: result, checkedAt };
  },
});
