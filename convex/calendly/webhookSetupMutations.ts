import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { log } from "../lib/observability/log";
import {
  getTenantCalendlyConnectionState,
  updateTenantCalendlyConnection,
  webhookSetupInProgress,
} from "../lib/tenantCalendlyConnection";

export const reserveRepair = internalMutation({
  args: { tenantId: v.id("tenants"), organizationUri: v.string(), accessToken: v.string() },
  handler: async (ctx, { tenantId, organizationUri, accessToken }) => {
    const tenant = await ctx.db.get("tenants", tenantId);
    const conn = await getTenantCalendlyConnectionState(ctx, tenantId);
    if (
      (tenant?.status !== "active" && tenant?.status !== "provisioning_webhooks") ||
      conn?.organizationUri !== organizationUri ||
      conn.accessToken !== accessToken ||
      webhookSetupInProgress(conn)
    ) {
      throw new Error("Calendly setup changed. Recheck the connection.");
    }
    const startedAt = Date.now();
    // Replacing a broken subscription cannot replay deliveries from the gap.
    await updateTenantCalendlyConnection(ctx, tenantId, {
      webhookProvisioningStartedAt: startedAt,
      ...(tenant.status === "active" ? { deliveryGapAt: startedAt } : {}),
    });
    return { startedAt, signingSecret: conn.webhookSecret };
  },
});

export const storeWebhookAndActivate = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    startedAt: v.number(),
    webhookUri: v.string(),
    webhookSecret: v.string(),
  },
  handler: async (ctx, { tenantId, webhookUri, webhookSecret, startedAt }) => {
    const tenant = await ctx.db.get("tenants", tenantId);
    if (!tenant) {
      log.warn("calendly.webhook_setup.rejected", {
        reason: "tenant_not_found",
        tenantId,
      });
      throw new Error("Tenant not found");
    }

    const conn = await getTenantCalendlyConnectionState(ctx, tenantId);
    if (
      (tenant.status !== "active" && tenant.status !== "provisioning_webhooks") ||
      conn?.webhookProvisioningStartedAt !== startedAt
    ) {
      throw new Error("Calendly setup is no longer active");
    }

    const isFirstOnboarding = !tenant.onboardingCompletedAt;
    await updateTenantCalendlyConnection(ctx, tenantId, {
      webhookUri,
      webhookSecret,
      connectionStatus: "connected",
      webhookProvisioningStartedAt: undefined,
    });
    await ctx.db.patch("tenants", tenantId, {
      status: "active" as const,
      onboardingCompletedAt: tenant.onboardingCompletedAt ?? Date.now(),
    });

    log.info("calendly.webhook.activated", {
      tenantId,
      previousStatus: tenant.status,
      isFirstOnboarding,
    });
  },
});
