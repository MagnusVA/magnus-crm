import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { BookingProvider, Mappings } from "../calvana/schema";
import { getTenantCalendlyConnectionState } from "./tenantCalendlyConnection";
import { PERMISSIONS } from "./permissions";
import { requireTenantUser } from "../requireTenantUser";

type Reader = Pick<QueryCtx, "db">;

// Only new bookings use the tenant preference. The provider on an existing
// meeting is permanent, including after an administrator switches back.
export function selectedProvider(tenant: Doc<"tenants">): BookingProvider {
  return tenant.bookingProvider ?? "calendly";
}

/** Provider history is for *new* invitations. Later changes to an existing
 * invitation always use its original provider. A delayed webhook may predate
 * the very first switch, when existing workspaces still used Calendly. */
export async function issuedWhileSelected(
  ctx: Reader,
  tenant: Doc<"tenants">,
  provider: BookingProvider,
  bookedAt: number,
) {
  const at = await ctx.db
    .query("bookingProviderChanges")
    .withIndex("by_tenantId_and_changedAt", (q) => q.eq("tenantId", tenant._id).lte("changedAt", bookedAt))
    .order("desc")
    .first();
  if (at)
    return (
      at.selected === provider &&
      !at.paused &&
      (at.changedAt !== bookedAt || (at.reason !== "switch" && at.reason !== "pause"))
    );
  if (tenant.bookingProviderVersion) {
    const first = await ctx.db
      .query("bookingProviderChanges")
      .withIndex("by_tenantId_and_changedAt", (q) => q.eq("tenantId", tenant._id))
      .first();
    if (first) return first.previous === provider;
  }
  return selectedProvider(tenant) === provider && !tenant.newBookingsPaused;
}

// A lost credential blocks new URLs without blocking login or moving prior calls.
export async function calendlyDisconnected(ctx: Reader, tenantId: Id<"tenants">) {
  const grant = await getTenantCalendlyConnectionState(ctx, tenantId);
  return grant?.connectionStatus === "disconnected";
}

export async function checkNewBooking(
  ctx: Reader,
  tenant: Doc<"tenants"> | null,
  provider: BookingProvider,
  expectedVersion?: number,
) {
  if (!tenant || tenant.status !== "active" || tenant.newBookingsPaused) {
    throw new ConvexError("New bookings are paused. Contact your administrator.");
  }
  if (
    selectedProvider(tenant) !== provider ||
    (expectedVersion !== undefined && (tenant.bookingProviderVersion ?? 0) !== expectedVersion)
  ) {
    throw new ConvexError("Booking settings changed. Refresh the link and try again.");
  }
  if (provider === "calendly" && (await calendlyDisconnected(ctx, tenant._id))) {
    throw new ConvexError("Reconnect Calendly before issuing new links.");
  }
  return tenant;
}

export async function requireNewBooking(
  ctx: Reader,
  tenantId: Id<"tenants">,
  provider: BookingProvider,
  expectedVersion?: number,
) {
  const tenant = await ctx.db.get("tenants", tenantId);
  return checkNewBooking(ctx, tenant, provider, expectedVersion);
}

/** Only the owner who claimed the invitation in time can activate a scheduler.
 * Finishing the provider sign-in later is fine. */
export function mayConnectScheduler(tenant: Doc<"tenants">, actorId: Id<"users">) {
  return (
    tenant.status === "active" ||
    tenant.status === "calendly_disconnected" ||
    (tenant.status === "pending_calendly" &&
      tenant.tenantOwnerId === actorId &&
      (tenant.inviteRedeemedAt ?? Date.now()) <= tenant.inviteExpiresAt)
  );
}

export async function requireBookingAdmin(ctx: QueryCtx | MutationCtx) {
  const actor = await requireTenantUser(ctx, [...PERMISSIONS["settings:manage"]]);
  const tenant = await ctx.db.get("tenants", actor.tenantId);
  if (!tenant || !mayConnectScheduler(tenant, actor.userId)) {
    throw new ConvexError("This workspace cannot connect a booking provider.");
  }
  return { tenant, userId: actor.userId };
}

export async function recordProviderChange(
  ctx: MutationCtx,
  tenant: Doc<"tenants">,
  userId: Id<"users">,
  reason: Doc<"bookingProviderChanges">["reason"],
  options: {
    selected?: BookingProvider;
    paused?: boolean;
    mappings?: Mappings;
    routes?: Doc<"bookingProviderChanges">["routes"];
    resetReports?: boolean;
  } = {},
) {
  const version = (tenant.bookingProviderVersion ?? 0) + 1;
  const previous = selectedProvider(tenant);
  const selected = options.selected ?? previous;
  const paused = options.paused ?? tenant.newBookingsPaused ?? false;
  const changedAt = Date.now();
  await ctx.db.patch("tenants", tenant._id, {
    bookingProvider: tenant.status === "active" || options.selected ? selected : tenant.bookingProvider,
    bookingProviderVersion: version,
    newBookingsPaused: paused,
    // Reports use their existing live source until warehouse parity is verified.
    ...(options.selected === "calvana" || options.resetReports ? { analyticsReports: [] } : {}),
  });
  await ctx.db.insert("bookingProviderChanges", {
    tenantId: tenant._id,
    userId,
    previous,
    selected,
    paused,
    changedAt,
    reason,
    version,
    mappings: options.mappings,
    routes: options.routes,
  });
  return version;
}

export function getCalvana(ctx: Reader, tenantId: Id<"tenants">) {
  return ctx.db
    .query("calvanaConnections")
    .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
    .unique();
}
