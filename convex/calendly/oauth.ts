"use node";

import { randomBytes, createHash } from "crypto";
import { v } from "convex/values";
import { action, env } from "../_generated/server";
import { internal } from "../_generated/api";
import { getIdentityOrgId } from "../lib/identity";
import { isExpectedError, rejectRequest } from "../lib/observability/errors";
import {
  log,
  logRequestContext,
  reportError,
} from "../lib/observability/log";
import {
  getCanonicalIdentityWorkosUserId,
  getRawWorkosUserId,
} from "../lib/workosUserId";
import { requireIdentity } from "../requireIdentity";
import {
  CALENDLY_FETCH_TIMEOUT_MS,
  calendlyHttpErrorMessage,
  readCalendlyErrorCode,
} from "./apiErrors";
import { provisionWebhookSubscription } from "./webhookSetup";

function getCalendlyClientId() {
  return env.CALENDLY_CLIENT_ID;
}


/** Raw WorkOS user id (`user_…`) for `logRequestContext`. */
function getDistinctId(identity: Parameters<typeof getCanonicalIdentityWorkosUserId>[0]) {
  const workosUserId = getCanonicalIdentityWorkosUserId(identity);
  return workosUserId ? getRawWorkosUserId(workosUserId) : undefined;
}


function getCalendlyRedirectUri() {
  return `${env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/callback/calendly`;
}

export const startOAuth = action({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }) => {
    const identity = await requireIdentity(ctx);
    logRequestContext({ distinctId: getDistinctId(identity) });

    const tenant = await ctx.runQuery(internal.tenants.getCalendlyTenant, {
      tenantId,
    });
    if (!tenant) {
      log.warn("calendly.oauth.rejected", {
        reason: "tenant_not_found",
        flow: "start",
        tenantId,
      });
      throw new Error("Tenant not found");
    }

    const identityOrgId = getIdentityOrgId(identity);
    if (!identityOrgId || identityOrgId !== tenant.workosOrgId) {
      throw rejectRequest("auth.organization_mismatch", "Not authorized", {
        flow: "start",
        tenantId,
        identityOrgId,
        tenantOrgId: tenant.workosOrgId,
      });
    }
    logRequestContext({ tenantId, workosOrgId: tenant.workosOrgId });

    if (
      tenant.status !== "active" &&
      tenant.status !== "pending_calendly" &&
      tenant.status !== "calendly_disconnected"
    ) {
      throw rejectRequest(
        "calendly.tenant_not_ready",
        "Tenant is not ready to connect Calendly",
        { flow: "start", tenantId, tenantStatus: tenant.status },
      );
    }

    const pkceVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256")
      .update(pkceVerifier)
      .digest("base64url");

    await ctx.runMutation(internal.calendly.oauthMutations.storePkceVerifier, {
      tenantId,
      pkceVerifier,
    });

    const clientId = getCalendlyClientId();
    if (!clientId) {
      throw new Error("Missing CALENDLY_CLIENT_ID");
    }

    const scopes = [
      "availability:read",
      "scheduled_events:write",
      "scheduled_events:read",
      "scheduling_links:write",
      "event_types:read",
      "users:read",
      "organizations:read",
      "webhooks:read",
      "webhooks:write",
      "routing_forms:read",
    ].join(" ");

    const params = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: getCalendlyRedirectUri(),
      code_challenge_method: "S256",
      code_challenge: codeChallenge,
      scope: scopes,
    });

    log.info("calendly.oauth.started", {
      tenantId,
      tenantStatus: tenant.status,
    });

    return {
      authorizeUrl: `https://auth.calendly.com/oauth/authorize?${params.toString()}`,
    };
  },
});

export const exchangeCodeAndProvision = action({
  args: {
    tenantId: v.id("tenants"),
    code: v.string(),
    // Older clients sent this. The callback always uses the server’s own origin.
    convexSiteUrl: v.optional(v.string()),
  },
  handler: async (ctx, { tenantId, code }) => {
    const identity = await requireIdentity(ctx);
    logRequestContext({ distinctId: getDistinctId(identity) });

    const tenant = await ctx.runQuery(internal.tenants.getCalendlyTenant, {
      tenantId,
    });
    if (!tenant) {
      log.warn("calendly.oauth.rejected", {
        reason: "tenant_not_found",
        flow: "exchange",
        tenantId,
      });
      throw new Error("Tenant not found");
    }

    const identityOrgId = getIdentityOrgId(identity);
    if (!identityOrgId || identityOrgId !== tenant.workosOrgId) {
      throw rejectRequest("auth.organization_mismatch", "Not authorized", {
        flow: "exchange",
        tenantId,
        identityOrgId,
        tenantOrgId: tenant.workosOrgId,
      });
    }
    logRequestContext({ tenantId, workosOrgId: tenant.workosOrgId });

    const tenantData = await ctx.runQuery(
      internal.calendly.oauthMutations.getPkceVerifier,
      { tenantId },
    );
    if (!tenantData?.pkceVerifier) {
      throw rejectRequest(
        "calendly.oauth_flow_expired",
        "No PKCE verifier found — OAuth flow may have expired",
        { flow: "exchange", tenantId },
      );
    }

    const startedAt = Date.now();
    // Keep the current connection untouched until the new account is verified.
    let step:
      | "token_exchange"
      | "verify_user"
      | "provision_webhook"
      | "activate_tenant"
      | "finish" = "token_exchange";

    try {
      const clientId = getCalendlyClientId();
      const clientSecret = env.CALENDLY_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        log.error("calendly.oauth.config_missing", {
          tenantId,
          hasClientId: Boolean(clientId),
          hasClientSecret: Boolean(clientSecret),
        });
        throw new Error("Missing Calendly OAuth configuration");
      }

      step = "token_exchange";
      const tokenResponse = await fetch("https://auth.calendly.com/oauth/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: getCalendlyRedirectUri(),
          code_verifier: tenantData.pkceVerifier,
        }).toString(),
        signal: AbortSignal.timeout(CALENDLY_FETCH_TIMEOUT_MS),
      });

      if (!tokenResponse.ok) {
        throw new Error(
          calendlyHttpErrorMessage(
            "token exchange",
            tokenResponse.status,
            await readCalendlyErrorCode(tokenResponse),
          ),
        );
      }

      const tokens = (await tokenResponse.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
        owner: string;
        organization: string;
      };

      step = "verify_user";
      const meResponse = await fetch("https://api.calendly.com/users/me", {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        signal: AbortSignal.timeout(CALENDLY_FETCH_TIMEOUT_MS),
      });
      if (!meResponse.ok) {
        throw new Error(calendlyHttpErrorMessage("users/me", meResponse.status));
      }

      const meData = (await meResponse.json()) as {
        resource?: {
          uri?: string;
          current_organization?: string;
        };
      };
      const organizationUri =
        tokens.organization ?? meData.resource?.current_organization;
      const userUri = tokens.owner ?? meData.resource?.uri;
      if (!organizationUri || !userUri) {
        log.warn("calendly.oauth.exchange_step_failed", {
          tenantId,
          step,
          reason: "missing_owner_or_org_uri",
          hasOrganizationUri: Boolean(organizationUri),
          hasUserUri: Boolean(userUri),
        });
        throw new Error(
          "Calendly token response did not include owner or organization",
        );
      }

      if (tenantData.organizationUri && tenantData.organizationUri !== organizationUri) {
        throw new Error("Reconnect the same Calendly organization to preserve existing bookings.");
      }
      step = "provision_webhook";
      await ctx.runMutation(internal.calendly.oauthMutations.reserveWebhook, {
        tenantId, verifier: tenantData.pkceVerifier,
      });
      const { webhookUri, signingSecret } = await provisionWebhookSubscription({
        tenantId, accessToken: tokens.access_token, organizationUri,
        convexSiteUrl: env.CONVEX_SITE_URL,
        signingSecret: tenantData.webhookSecret,
      });
      step = "activate_tenant";
      await ctx.runMutation(internal.calendly.oauthMutations.finishOAuth, {
        tenantId, verifier: tenantData.pkceVerifier,
        accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
        tokenExpiresAt: Date.now() + tokens.expires_in * 1000,
        organizationUri, userUri, webhookUri, webhookSecret: signingSecret,
      });
      step = "finish";
      await ctx.scheduler.runAfter(0, internal.calendly.orgMembers.syncForTenant, {
        tenantId,
      });
      // Event type metadata sync is manual-only for the MVP.

      log.info("calendly.oauth.connected", {
        tenantId,
        reconnect: Boolean(tenantData.organizationUri),
        reusedWebhookSecret: Boolean(tenantData.webhookSecret),
        durationMs: Date.now() - startedAt,
      });

      return { success: true };
    } catch (error) {
      // An expired flow is the caller's to retry; rejectRequest logged it.
      if (!isExpectedError(error)) {
        reportError("calendly.oauth.exchange_failed", error, {
          integration: "calendly",
          fingerprint: `calendly.oauth.exchange_failed:${step}`,
          tenantId,
          failedStep: step,
          durationMs: Date.now() - startedAt,
        });
      }

      throw error;
    }
  },
});
