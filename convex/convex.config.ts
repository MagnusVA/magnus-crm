import workpool from "@convex-dev/workpool/convex.config.js";
import aggregate from "@convex-dev/aggregate/convex.config";
import migrations from "@convex-dev/migrations/convex.config";
import workOSAuthKit from "@convex-dev/workos-authkit/convex.config";
import posthog from "@posthog/convex/convex.config.js";
import rateLimiter from "@convex-dev/rate-limiter/convex.config.js";
import mcpGateway from "convex-mcp-gateway/convex.config";
import { defineApp } from "convex/server";
import { v } from "convex/values";

// Environment variables, read through `env` from `_generated/server`.
// Deploys check that required variables are set, so set a new required
// variable on every deployment before deploying code that declares it.
const app = defineApp({
  env: {
    WORKOS_CLIENT_ID: v.string(),
    WORKOS_API_KEY: v.string(),
    SYSTEM_ADMIN_ORG_ID: v.string(),
    INVITE_SIGNING_SECRET: v.string(),
    CALENDLY_CLIENT_ID: v.string(),
    CALENDLY_CLIENT_SECRET: v.string(),

    // Convex HTTP action origin used to register the Fathom webhook.
    CONVEX_SITE_URL: v.optional(v.string()),

    // The Magnus app registered in Fathom (Settings → API Access → Public
    // App). Optional: without all three, closers can't connect and Profile
    // says Fathom isn't set up. FATHOM_TOKEN_KEY is 32 random bytes in
    // base64; it encrypts each closer's tokens and webhook secret.
    FATHOM_CLIENT_ID: v.optional(v.string()),
    FATHOM_CLIENT_SECRET: v.optional(v.string()),
    FATHOM_TOKEN_KEY: v.optional(v.string()),
    CALVANA_TOKEN_KEY: v.optional(v.string()),
    // "1" stops automatic transfer checks and rejects an in-flight commit.
    CALVANA_TRANSFER_RECOVERY_DISABLED: v.optional(v.string()),
    CALVANA_TRANSFER_IMPORTS_DISABLED: v.optional(v.string()),
    CALVANA_QUALIFIED_IMPORT_REVIEW_DISABLED: v.optional(v.string()),
    CALVANA_JOINED_MOVE_REVIEW_DISABLED: v.optional(v.string()),
    // The app's webhook secret from Fathom's app page (whsec_…). Fathom's API
    // docs only describe a secret per webhook; this one is used when a new
    // webhook comes back without its own, and to verify deliveries it signs.
    FATHOM_WEBHOOK_SECRET: v.optional(v.string()),
    // "on" adds PKCE (S256) to the sign-in. Off by default until it's been
    // seen to work against Fathom.
    FATHOM_OAUTH_PKCE: v.optional(v.string()),

    // Public app URL for links in Slack messages.
    APP_URL: v.optional(v.string()),
    // Public app URL for invite links and the Calendly OAuth redirect.
    NEXT_PUBLIC_APP_URL: v.optional(v.string()),

    LINK_PORTAL_SESSION_SECRET: v.optional(v.string()),
    LINK_PORTAL_PASSWORD_PEPPER: v.optional(v.string()),

    SLACK_CLIENT_ID: v.optional(v.string()),
    SLACK_CLIENT_SECRET: v.optional(v.string()),
    SLACK_REDIRECT_URI: v.optional(v.string()),
    SLACK_SIGNING_SECRET: v.optional(v.string()),
    // Set only while rotating the signing secret.
    SLACK_SIGNING_SECRET_PREVIOUS: v.optional(v.string()),
    SLACK_STATE_SIGNING_SECRET: v.optional(v.string()),

    // PostHog project token (`phc_…`). The PostHog component requires it, so
    // set it to `disabled` on deployments that shouldn't report events.
    POSTHOG_PROJECT_TOKEN: v.string(),
    // Defaults to https://us.i.posthog.com.
    POSTHOG_HOST: v.optional(v.string()),

    // Reporting database (docs/plans/clickhouse-reporting.md §7.3). Unset on
    // dev: ClickHouse holds only production data, so answers fail there with
    // "not configured". `CLICKHOUSE_URL` is the HTTPS endpoint, port included.
    CLICKHOUSE_URL: v.optional(v.string()),
    CLICKHOUSE_USER: v.optional(v.string()),
    CLICKHOUSE_PASSWORD: v.optional(v.string()),
    // Set to 1 once the meetings view includes the two synced booking fields.
    CLICKHOUSE_MEETING_FIELDS: v.optional(v.string()),
    // Signs Fivetran's `sync_end` webhook to `/analytics/fivetran`.
    FIVETRAN_WEBHOOK_SECRET: v.optional(v.string()),
    // Runs a tenant's pages and API callers may start in 24 hours, a whole
    // number. Unset means no limit. The post-sync batch doesn't count.
    ANALYTICS_DAILY_RUN_BUDGET: v.optional(v.string()),

    // AI assistants over MCP (docs/plans/closer-assistant.md §6.1). Both
    // optional: the /mcp routes answer 404 unless both are set, and
    // convex/mcp/http.ts verifies AuthKit tokens with them. AUTHKIT_DOMAIN is
    // the AuthKit issuer, such as
    // https://magnus-crm.authkit.app; MCP_RESOURCE_URL is this deployment's
    // https://<deployment>.convex.site/mcp, the access tokens' audience.
    AUTHKIT_DOMAIN: v.optional(v.string()),
    MCP_RESOURCE_URL: v.optional(v.string()),
  },
});
app.use(workpool, { name: "webhookWorkpool" });
app.use(workpool, { name: "reportingWorkpool" });
app.use(workpool, { name: "analyticsWorkpool" });
app.use(workOSAuthKit);
app.use(migrations);
app.use(posthog, {
  env: {
    POSTHOG_PROJECT_TOKEN: app.env.POSTHOG_PROJECT_TOKEN,
    POSTHOG_HOST: app.env.POSTHOG_HOST,
    // Feature flags aren't evaluated server-side, so skip the refresh loop.
    POSTHOG_DISABLE_LOCAL_EVALUATION: "true",
  },
});
app.use(aggregate, { name: "meetingsByStatus" });
app.use(aggregate, { name: "paymentSums" });
app.use(aggregate, { name: "opportunityByStage" });
app.use(aggregate, { name: "openDealAging" });
app.use(aggregate, { name: "personLosses" });
app.use(aggregate, { name: "leadStageEntries" });
app.use(aggregate, { name: "activityEventCounts" });
app.use(aggregate, { name: "prospectConversions" });
app.use(aggregate, { name: "leadGenDealsByWorker" });
app.use(aggregate, { name: "slackQualificationsByUser" });
app.use(aggregate, { name: "slackQualificationsByTime" });
app.use(aggregate, { name: "billingPaymentsByStatus" });
app.use(aggregate, { name: "billingPaymentsByStatusProgram" });
app.use(aggregate, { name: "billingPaymentsByStatusType" });
app.use(aggregate, { name: "billingPaymentsByStatusProgramType" });
app.use(aggregate, { name: "resparkPool" });
app.use(aggregate, { name: "resparkTeamPool" });
app.use(aggregate, { name: "resparkResultsByWorker" });
// The MCP endpoint's sessions, tool registry and audit log.
app.use(mcpGateway);
// 60 MCP calls a minute per user (closer-assistant.md §6.8).
app.use(rateLimiter);

export default app;
