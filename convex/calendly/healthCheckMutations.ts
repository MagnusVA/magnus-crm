import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import {
  getStoredTenantCalendlyConnection,
  getTenantCalendlyConnectionState,
  updateTenantCalendlyConnection,
} from "../lib/tenantCalendlyConnection";

const PROVISIONING_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

export const listStuckProvisioningTenants = internalQuery({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - PROVISIONING_TIMEOUT_MS;
    const stuck: Array<{ tenantId: Id<"tenants">; companyName: string; startedAt: number }> = [];

    for await (const tenant of ctx.db
      .query("tenants")
      .withIndex("by_status", (q) => q.eq("status", "provisioning_webhooks"))) {
      const connection = await getTenantCalendlyConnectionState(ctx, tenant._id);
      const startedAt =
        connection?.webhookProvisioningStartedAt ?? tenant._creationTime;
      if (startedAt >= cutoff) {
        continue;
      }

      stuck.push({
        tenantId: tenant._id,
        companyName: tenant.companyName,
        startedAt,
      });

      if (stuck.length >= 100) {
        break;
      }
    }

    return stuck;
  },
});

/** The owner can finish onboarding with either provider after the scan. */
export const revertIfStillStuck = internalMutation({
  args: {tenantId:v.id("tenants"),startedAt:v.number()},
  handler:async(ctx,{tenantId,startedAt})=>{
    const tenant=await ctx.db.get("tenants",tenantId);
    if (tenant?.status!=="provisioning_webhooks" || startedAt>=Date.now()-PROVISIONING_TIMEOUT_MS) return false;
    const connection=await getTenantCalendlyConnectionState(ctx,tenantId);
    if ((connection?.webhookProvisioningStartedAt ?? tenant._creationTime)!==startedAt) return false;
    await updateTenantCalendlyConnection(ctx,tenantId,{webhookProvisioningStartedAt:undefined});
    await ctx.db.patch("tenants",tenantId,{status:"pending_calendly"});
    return true;
  },
});

// Unlike the cron heartbeat, only a successful read of this exact
// subscription and grant counts towards a provider switch.
export const recordSwitchCheck = internalMutation({
  args: {
    tenantId: v.id("tenants"), accessToken: v.string(), webhookUri: v.string(),
    verified: v.boolean(),
  },
  handler: async (ctx, { tenantId, accessToken, webhookUri, verified }) => {
    const conn = await getStoredTenantCalendlyConnection(ctx, tenantId);
    const tenant = await ctx.db.get("tenants", tenantId);
    if (tenant?.status !== "active" || !conn || conn.calendlyAccessToken !== accessToken ||
        conn.calendlyWebhookUri !== webhookUri || conn.connectionStatus === "disconnected") return false;
    await ctx.db.patch("tenantCalendlyConnections", conn._id, {
      lastWebhookVerifiedAt: verified ? Date.now() : undefined,
      ...(!verified ? { deliveryGapAt: Date.now() } : {}),
    });
    return verified;
  },
});

export const markTenantHealthChecked = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    checkedAt: v.number(),
  },
  handler: async (ctx, { tenantId, checkedAt }) => {
    await updateTenantCalendlyConnection(ctx, tenantId, {
      lastHealthCheckAt: checkedAt,
    });
  },
});
