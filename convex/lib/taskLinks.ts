import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { returnForm } from "../calvana/links";
import { calendlyDisconnected, checkNewBooking, selectedProvider } from "./bookingProvider";
import { loadFollowedMeeting } from "./followedMeeting";
import { bookingUrlKey, calendarHolderUri, isCalendlyHost } from "./closerLinks";
import { calendlyConnected, getTenantCalendlyConnectionState } from "./tenantCalendlyConnection";
import { isCalendlyBookable } from "./bookingSetup/coverage";
import { personalCalendarMissing } from "./outcomeCores";

type Reader = QueryCtx | MutationCtx;
type Target = { base: string; version: number; formId?: string; closerId: Id<"users"> };

// Pasted personal links can predate the catalog. A known inactive URL must
// stay unavailable unless a live replacement has taken over the same path.
// Load the tenant's catalog once for the whole switch preview.
export async function calendlyReturnCheck(ctx: Reader, tenantId: Id<"tenants">) {
  const configs = await ctx.db
    .query("eventTypeConfigs")
    .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
    .take(501);
  const known = new Map<string, boolean>();
  for (const config of configs) {
    for (const url of [config.calendlySchedulingUrl, config.bookingBaseUrl]) {
      const key = bookingUrlKey(url);
      if (key) known.set(key, known.get(key) || isCalendlyBookable(config));
    }
  }
  return (url: string | undefined, requiredHost?: string) => {
    const key = bookingUrlKey(url);
    if (!key) return false;
    if (!requiredHost) return known.get(key) ?? configs.length <= 500;
    // An older personal page can still work after the closer changes their
    // default. Require an unambiguous active owner for the saved address.
    if (configs.length > 500) return false;
    const matches = configs.filter((c) => isCalendlyBookable(c) &&
      bookingUrlKey(c.calendlySchedulingUrl) === key);
    return matches.length > 0 && matches.every((c) =>
      c.notSalesCallAt === undefined && calendarHolderUri(c) === requiredHost);
  };
}

// Preview and copy use the same check. Only Calendly's single-use URLs
// lack a reusable event page to match against the synced host catalog.
export async function calendlyFallbackCheck(ctx: Reader, tenantId: Id<"tenants">) {
  const connected = calendlyConnected(await getTenantCalendlyConnectionState(ctx, tenantId));
  const available = connected ? await calendlyReturnCheck(ctx, tenantId) : null;
  return (saved: string | undefined, closer: Doc<"users">) => {
    if (!available || !saved || !bookingUrlKey(saved)) return null;
    const url = new URL(saved);
    if (url.protocol !== "https:" || !isCalendlyHost(url.hostname)) return null;
    if (url.pathname.startsWith("/d/") && !url.searchParams.has("utm_source"))
      return available(saved) ? "single" : null;
    return closer.calendlyUserUri && available(saved, closer.calendlyUserUri) ? "personal" : null;
  };
}

// A return promises the assigned closer and the deal's program. A routing
// form could disqualify a returning customer or book them with another host.
export async function returnTarget(
  ctx: Reader,
  deal: Doc<"opportunities">,
  closerId: Id<"users">,
  admin = false,
  pending?: Doc<"followUps">,
): Promise<Target> {
  const tenant = await ctx.db.get("tenants", deal.tenantId);
  if (!tenant) throw new ConvexError("Workspace unavailable.");
  const provider = selectedProvider(tenant);
  await checkNewBooking(ctx, tenant, provider);
  const closer = await ctx.db.get("users", closerId);
  if (
    !closer ||
    closer.tenantId !== tenant._id ||
    closer.role !== "closer" ||
    closer.deletedAt ||
    !closer.isActive ||
    deal.assignedCloserId !== closerId
  ) {
    throw new ConvexError("Check the closer assigned to this deal.");
  }
  const version = tenant.bookingProviderVersion ?? 0;
  if (provider === "calvana") {
    const form = await returnForm(ctx, deal, closerId);
    if (form && (!pending?.calvanaFormId || pending.calvanaFormId === form.formId)) {
      return { base: form.url, formId: form.formId, closerId, version };
    }
    // Only a validated pending task can reuse an existing Calendly destination.
    // Copying a Calvana form records its ID but leaves the original URL intact.
    if (pending?.schedulingLinkUrl) {
      const fallback = await calendlyFallbackCheck(ctx, tenant._id);
      if (fallback(pending.schedulingLinkUrl, closer)) return { base: pending.schedulingLinkUrl, closerId, version };
    }
    throw new ConvexError("Set up a Calvana return form for this closer in Booking → Hosts & links.");
  }
  if (!closer.personalEventTypeUri) {
    if (admin) throw new Error("Assigned closer has no personal event type URI configured");
    throw personalCalendarMissing();
  }
  const available = await calendlyReturnCheck(ctx, tenant._id);
  if (!available(closer.personalEventTypeUri)) {
    throw new ConvexError("Check the closer’s personal Calendly link in Booking before sharing it.");
  }
  return { base: closer.personalEventTypeUri, closerId, version };
}

export function buildTaskLink(
  target: Target,
  dealId: Id<"opportunities">,
  kind: "noshow_resched" | "follow_up",
  reference: Id<"meetings"> | Id<"followUps">,
) {
  const url = new URL(target.base);
  if (target.formId) {
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
  }
  url.searchParams.set("utm_source", "ptdom");
  url.searchParams.set("utm_medium", kind);
  url.searchParams.set("utm_campaign", dealId);
  url.searchParams.set("utm_content", reference);
  if (!target.formId) url.searchParams.set("utm_term", target.closerId);
  return {
    schedulingLinkUrl: url.toString(),
    ...(target.version ? { bookingProviderVersion: target.version } : {}),
    ...(target.formId ? { calvanaFormId: target.formId } : {}),
  };
}

// The switch preview and the copy mutation must agree about the exact
// deal, owner and missed appointment a pending task can return to.
export async function pendingLinkDeal(ctx: Reader, task: Doc<"followUps">) {
  if (task.type !== "scheduling_link" || task.status !== "pending") return null;
  const deal = await ctx.db.get("opportunities", task.opportunityId);
  if (
    !deal ||
    deal.tenantId !== task.tenantId ||
    deal.leadId !== task.leadId ||
    deal.outcome !== "open" ||
    deal.assignedCloserId !== task.closerId
  )
    return null;
  const missed = task.reason === "no_show_follow_up";
  if (missed) {
    const source = await loadFollowedMeeting(ctx, task);
    if (
      !source ||
      source.tenantId !== task.tenantId ||
      source.opportunityId !== deal._id ||
      source.status !== "no_show"
    )
      return null;
  }
  return deal;
}

// An issued link might already be in an email. Keep its association when a
// new copy switches providers. Only the pending task can be redeemed.
export async function pendingLink(ctx: Reader, task: Doc<"followUps">) {
  const deal = await pendingLinkDeal(ctx, task);
  if (!deal) return null;
  const missed = task.reason === "no_show_follow_up";
  const tenant = await ctx.db.get("tenants", task.tenantId);
  if (!tenant || tenant.status !== "active" || tenant.newBookingsPaused) return null;
  const version = tenant.bookingProviderVersion ?? 0;
  if (
    selectedProvider(tenant) === "calendly" &&
    task.schedulingLinkUrl &&
    !task.calvanaFormId &&
    ((missed && !task.sourceMeetingId) || (task.bookingProviderVersion ?? 0) === version)
  ) {
    const user = await ctx.db.get("users", task.closerId);
    if (!user?.isActive || user.tenantId !== task.tenantId || user.role !== "closer" || user.deletedAt)
      return null;
    // Preserve a real single-use Calendly link created through its API.
    if ((missed && !task.sourceMeetingId) || !task.schedulingLinkUrl.includes("utm_source=ptdom")) {
      if (await calendlyDisconnected(ctx, tenant._id)) return null;
      const available = await calendlyReturnCheck(ctx, tenant._id);
      if (!available(task.schedulingLinkUrl)) return null;
      return { url: task.schedulingLinkUrl, version, formId: undefined };
    }
  }
  if (missed && !task.sourceMeetingId) return null;
  let target: Target;
  try {
    target = await returnTarget(ctx, deal, task.closerId, false, task);
  } catch (error) {
    if (error instanceof ConvexError) return null;
    throw error;
  }
  const link = buildTaskLink(
    target,
    deal._id,
    missed ? "noshow_resched" : "follow_up",
    missed ? task.sourceMeetingId! : task._id,
  );
  return { url: link.schedulingLinkUrl, version, formId: target.formId };
}

// Bulk task lists must never serve a saved URL after a settings change.
// The individual preview and copy endpoints revalidate the current route.
export function visibleTaskLink(tenant: Doc<"tenants"> | null, task: Doc<"followUps">) {
  return tenant &&
    tenant.status === "active" &&
    !tenant.newBookingsPaused &&
    task.tenantId === tenant._id &&
    task.status === "pending" &&
    (task.bookingProviderVersion ?? 0) === (tenant.bookingProviderVersion ?? 0) &&
    selectedProvider(tenant) === "calendly" &&
    !task.calvanaFormId
    ? task.schedulingLinkUrl
    : undefined;
}
