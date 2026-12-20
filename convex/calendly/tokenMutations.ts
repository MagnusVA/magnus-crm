import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import {
  getTenantCalendlyConnectionState,
  updateTenantCalendlyConnection,
} from "../lib/tenantCalendlyConnection";
import { log } from "../lib/observability/log";

const lease = { tenantId: v.id("tenants"), lockUntil: v.number(), expectedToken: v.string() };

export const acquireTokenRefreshLock = internalMutation({
  args: lease,
  handler: async (ctx, { tenantId, lockUntil, expectedToken }) => {
    const tenant = await ctx.db.get("tenants", tenantId);
    if (!tenant) {
      log.warn("calendly.token.rejected", {
        reason: "tenant_not_found",
        operation: "acquire_refresh_lock",
        tenantId,
      });
      throw new Error("Tenant not found");
    }

    const connection = await getTenantCalendlyConnectionState(ctx, tenantId);
    const now = Date.now();
    if ((tenant.status !== "active" && tenant.status !== "provisioning_webhooks") ||
        connection?.refreshToken !== expectedToken || lockUntil <= now) return { acquired: false as const };
    if (connection.refreshLockUntil && connection.refreshLockUntil > now) {
      // refreshTenantTokenCore logs this as `lock_held` with `lockRace`.
      return {
        acquired: false as const,
        lockUntil: connection.refreshLockUntil,
      };
    }

    await updateTenantCalendlyConnection(ctx, tenantId, {
      refreshLockUntil: lockUntil,
    });
    return { acquired: true as const, lockUntil };
  },
});

export const releaseTokenRefreshLock = internalMutation({
  args: lease,
  handler: async (ctx, { tenantId, lockUntil, expectedToken }) => {
    // Reconnecting can replace the grant and start a new refresh while the
    // first HTTP request is still in flight. Only its owner can release it.
    const connection = await getTenantCalendlyConnectionState(ctx, tenantId);
    if (connection?.refreshToken !== expectedToken || connection.refreshLockUntil !== lockUntil) return;
    await updateTenantCalendlyConnection(ctx, tenantId, {
      refreshLockUntil: undefined,
    });
  },
});

export const listActiveTenantIds = internalQuery({
  args: {},
  handler: async (ctx) => {
    const tenantIds: Array<Id<"tenants">> = [];
    for await (const tenant of ctx.db
      .query("tenants")
      .withIndex("by_status", (q) => q.eq("status", "active"))) {
      const connection = await getTenantCalendlyConnectionState(ctx, tenant._id);
      // Retain jobs for Calendly calls booked before a switch. Workspaces
      // with only Calvana have neither a grant nor anything to refresh.
      if (connection?.refreshToken && connection.connectionStatus !== "disconnected") {
        tenantIds.push(tenant._id);
      }
    }
    return tenantIds;
  },
});
