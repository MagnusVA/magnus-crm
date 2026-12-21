"use node";

import { z } from "zod";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { normalizeEmail } from "../lib/normalization";
import { sha256Hex } from "../lib/secretBox";
import { grantIssue, legacyInvitation, legacyIssue, lookupTimeout, sameInvitationUris, type LegacyProof } from "./legacyCancellation";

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
      const signal = AbortSignal.timeout(lookupTimeout);
      let remaining = 512 * 1024;
      const get = async (url: string) => {
        const response = await fetch(url, {
          method: "GET", redirect: "error", signal, headers: { authorization: "Bearer " + token },
        });
        if (!response.ok) throw response.status;
        if (!response.body) throw new Error("Missing response");
        const reader = response.body.getReader();
        const text = new TextDecoder("utf-8", { fatal: true });
        let json = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return JSON.parse(json + text.decode());
          remaining -= value.byteLength;
          if (remaining < 0) {
            await reader.cancel();
            throw new Error("Calendly response too large");
          }
          json += text.decode(value, { stream: true });
        }
      };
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
