import { v } from "convex/values";
import { internalMutation, internalQuery, type QueryCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { mayConnectScheduler, recordProviderChange } from "../lib/bookingProvider";
import { requireTenantUser } from "../requireTenantUser";
import {
  ensureTenantCalendlyConnection,
  getStoredTenantCalendlyConnection,
  webhookSetupInProgress,
  updateTenantCalendlyConnection,
} from "../lib/tenantCalendlyConnection";

async function authorize(ctx: QueryCtx, tenantId: Id<"tenants">) {
  const actor = await requireTenantUser(ctx, ["tenant_master", "tenant_admin"]);
  const tenant = await ctx.db.get("tenants", actor.tenantId);
  if (!tenant || actor.tenantId !== tenantId || !mayConnectScheduler(tenant, actor.userId)) {
    throw new Error("Cannot connect Calendly for this workspace");
  }
  return { tenant, actor };
}

export const storePkceVerifier = internalMutation({
  args: { tenantId: v.id("tenants"), pkceVerifier: v.string() },
  handler: async (ctx, { tenantId, pkceVerifier }) => {
    const { actor } = await authorize(ctx, tenantId);
    const connection = await ensureTenantCalendlyConnection(ctx, tenantId);
    if (webhookSetupInProgress(connection))
      throw new Error("Calendly setup is in progress. Try again shortly.");
    await ctx.db.patch("tenantCalendlyConnections", connection._id, {
      codeVerifier: pkceVerifier,
      oauthInitiator: actor.userId,
      oauthExpiresAt: Date.now() + 15 * 60_000,
    });
  },
});

async function oauthSession(ctx: QueryCtx, tenantId: Id<"tenants">) {
  const { tenant, actor } = await authorize(ctx, tenantId);
  const connection = await getStoredTenantCalendlyConnection(ctx, tenantId);
  if (
    !connection?.codeVerifier ||
    connection.oauthInitiator !== actor.userId ||
    (connection.oauthExpiresAt ?? 0) <= Date.now()
  )
    return null;
  return { tenant, actor, connection };
}

export const getPkceVerifier = internalQuery({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }) => {
    const session = await oauthSession(ctx, tenantId);
    return (
      session && {
        pkceVerifier: session.connection.codeVerifier,
        organizationUri: session.connection.calendlyOrganizationUri,
        webhookSecret: session.connection.calendlyWebhookSigningKey,
      }
    );
  },
});

// Serialize the last external step with teardown and subscription repairs.
// The token exchange and /users/me request can outlive the original session.
export const reserveWebhook = internalMutation({
  args: { tenantId: v.id("tenants"), verifier: v.string() },
  handler: async (ctx, { tenantId, verifier }) => {
    const session = await oauthSession(ctx, tenantId);
    if (
      !session ||
      session.connection.codeVerifier !== verifier ||
      webhookSetupInProgress(session.connection)
    ) {
      throw new Error("Calendly connection changed. Start again.");
    }
    const now = Date.now();
    // Give an accepted exchange its bounded provisioning window even if the
    // admin started it near the end of the original 15-minute session.
    await ctx.db.patch("tenantCalendlyConnections", session.connection._id, {
      webhookProvisioningStartedAt: now,
      oauthExpiresAt: Math.max(session.connection.oauthExpiresAt ?? 0, now + 150_000),
    });
  },
});

// A failed or abandoned authorization cannot clear the active credentials.
// The previous account keeps its subscription and signs existing invitations.
export const finishOAuth = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    verifier: v.string(),
    accessToken: v.string(),
    refreshToken: v.string(),
    tokenExpiresAt: v.number(),
    organizationUri: v.string(),
    userUri: v.string(),
    webhookUri: v.string(),
    webhookSecret: v.string(),
  },
  handler: async (ctx, { tenantId, verifier, ...values }) => {
    const session = await oauthSession(ctx, tenantId);
    if (
      !session ||
      session.connection.codeVerifier !== verifier ||
      (session.connection.calendlyOrganizationUri &&
        session.connection.calendlyOrganizationUri !== values.organizationUri)
    ) {
      throw new Error("Calendly connection changed. Start again.");
    }
    // A different subscription cannot replay changes missed by its predecessor.
    // Writing the webhook URI also clears the previous live verification.
    const replaced =
      session.connection.calendlyOrganizationUri &&
      session.connection.calendlyWebhookUri !== values.webhookUri;
    await updateTenantCalendlyConnection(ctx, tenantId, {
      ...values,
      ...(replaced ? { deliveryGapAt: Date.now() } : {}),
      pkceVerifier: undefined,
      refreshLockUntil: undefined,
      lastRefreshedAt: Date.now(),
      connectionStatus: "connected",
      webhookProvisioningStartedAt: undefined,
    });
    await ctx.db.patch("tenantCalendlyConnections", session.connection._id, {
      oauthInitiator: undefined,
      oauthExpiresAt: undefined,
    });
    await ctx.db.patch("tenants", tenantId, {
      status: "active",
      onboardingCompletedAt: session.tenant.onboardingCompletedAt ?? Date.now(),
    });
    await recordProviderChange(
      ctx,
      session.tenant,
      session.actor.userId,
      "connection",
      session.tenant.bookingProvider ? {} : { selected: "calendly" },
    );
  },
});

export const markDisconnected = internalMutation({
  args: { tenantId: v.id("tenants"), expectedToken: v.optional(v.string()) },
  handler: async (ctx, { tenantId, expectedToken }) => {
    const row = await getStoredTenantCalendlyConnection(ctx, tenantId);
    if (row && row.calendlyRefreshToken === expectedToken) {
      await ctx.db.patch("tenantCalendlyConnections", row._id, {
        connectionStatus: "disconnected",
        lastWebhookVerifiedAt: undefined,
      });
    }
  },
});

export const storeConnectionTokens = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    expectedToken: v.string(),
    accessToken: v.string(),
    refreshToken: v.string(),
    tokenExpiresAt: v.number(),
    organizationUri: v.optional(v.string()),
    userUri: v.optional(v.string()),
  },
  handler: async (ctx, { tenantId, expectedToken, ...tokens }) => {
    const row = await getStoredTenantCalendlyConnection(ctx, tenantId);
    if (!row || row.calendlyRefreshToken !== expectedToken) {
      throw new Error("Calendly connection changed during refresh");
    }
    await updateTenantCalendlyConnection(ctx, tenantId, {
      ...tokens,
      refreshLockUntil: undefined,
      lastRefreshedAt: Date.now(),
      connectionStatus: "connected",
    });
  },
});
