import { v } from "convex/values";
import { internalQuery, type QueryCtx } from "../../../_generated/server";
import { getCalvana } from "../../../lib/bookingProvider";
import { approved, roster, routeIssue } from "../../../calvana/catalog";
import { buildCalendlyConnectionStatus } from "../../../calendly/oauthQueriesCore";
import { buildSlackInstallationStatus } from "../../../slack/channelsCore";
import { closerConnectionRows } from "../../../fathom/closerConnections";
import { closerRecordingRate, isLowRecordingRate } from "../../../fathom/coverage";
import { createLiveReadState } from "../../../lib/liveQueryBounds";
import { fathomConfigured } from "../../../fathom/config";
import { buildBookingHealthIssues } from "../../../operations/bookingHealthCore";
import { buildWorkHealth } from "../../../operations/workStatusCore";
import { getTenantCalendlyConnectionState } from "../../../lib/tenantCalendlyConnection";
import { readSyncRow } from "../../../analytics/results";
import { mcpCallerValidator, requireMcpAdmin } from "../../guard";
import { formatLocal } from "../../time";
import { appLink } from "../prepare";
import type { Admin } from "./common";

export const healthArea = v.union(
  v.literal("calendly"),
  v.literal("calvana"),
  v.literal("slack"),
  v.literal("fathom"),
  v.literal("booking_deliveries"),
  v.literal("projections"),
  v.literal("report_freshness"),
  v.literal("sign_in"),
);
export const healthArgs = { area: v.optional(healthArea) };
export const healthRowValidator = v.object({
  area: healthArea,
  status: v.union(
    v.literal("ok"),
    v.literal("warning"),
    v.literal("error"),
    v.literal("unknown"),
  ),
  observedAt: v.union(v.string(), v.null()),
  reasonCodes: v.array(v.string()),
  allowedActions: v.array(v.string()),
  openInMagnus: v.string(),
});
type Area =
  | "calendly"
  | "calvana"
  | "slack"
  | "fathom"
  | "booking_deliveries"
  | "projections"
  | "report_freshness"
  | "sign_in";
type HealthRow = {
  area: Area;
  status: "ok" | "warning" | "error" | "unknown";
  observedAt: string | null;
  reasonCodes: string[];
  allowedActions: string[];
  openInMagnus: string;
};
export async function buildHealth(ctx: QueryCtx, me: Admin, area?: Area) {
  const rows: HealthRow[] = [];
  const wants = (key: Area) => !area || area === key;
  const push = (
    key: Area,
    status: HealthRow["status"],
    codes: string[],
    observedAt: number | null,
    path: string,
  ) =>
    rows.push({
      area: key,
      status,
      reasonCodes: codes,
      observedAt:
        observedAt === null ? null : formatLocal(observedAt, me.timeZone),
      allowedActions: ["magnus_health"],
      openInMagnus: appLink(path),
    });
  const tenant = wants("calendly") || wants("calvana") ? await ctx.db.get("tenants",me.tenantId) : null;
  const selected=tenant?.bookingProvider ?? "calendly";
  if (area === "calvana" || (!area && selected === "calvana")) {
    const conn = await getCalvana(ctx,me.tenantId);
    const codes:string[]=[];
    if (!conn?.verifiedAt) codes.push("not_connected");
    else {
      if (conn.error) codes.push("reconnect_required");
      if (conn.syncError) codes.push("sync_failed");
      const mappings=conn.mappings;
      const people=await roster(ctx,me.tenantId);
      if (!approved(conn) || !mappings?.forms.some(f=>f.purpose!=="return") ||
          mappings.forms.some(f=>routeIssue(conn.catalog,mappings,people,f))) codes.push("setup_incomplete");
    }
    if (selected==="calvana" && tenant?.newBookingsPaused) codes.push("bookings_paused");
    push("calvana",!conn?.verifiedAt?"unknown":conn.error?"error":codes.length?"warning":"ok",
      codes,conn?.lastSyncAt ?? conn?.checkedAt ?? null,"/workspace/settings?tab=booking&provider=calvana");
  }
  if (area === "calendly" || (!area && selected === "calendly")) {
    const c = await buildCalendlyConnectionStatus(ctx, me.tenantId);
    const connection = await getTenantCalendlyConnectionState(ctx, me.tenantId);
    const observations = [c?.lastEventTypeSyncCompletedAt, c?.lastTokenRefresh, connection?.lastHealthCheckAt].filter((at): at is number => typeof at === "number");
    push(
      "calendly",
      !c?.hasAccessToken
        ? "unknown"
        : c.needsReconnect
          ? "error"
          : c.lastEventTypeSyncStatus === "failed"
            ? "warning"
            : !c.calendlyWebhookUri || !c.hasWebhookSigningKey
              ? "warning"
              : "ok",
      !c?.hasAccessToken
        ? ["not_connected"]
        : c.needsReconnect
          ? ["reconnect_required"]
          : c.lastEventTypeSyncStatus === "failed"
            ? ["sync_failed"]
            : !c.calendlyWebhookUri || !c.hasWebhookSigningKey
              ? ["webhook_incomplete"]
              : [],
      observations.length ? Math.max(...observations) : null,
      "/workspace/settings?tab=booking&provider=calendly",
    );
  }
  if (wants("slack")) {
    const s = await buildSlackInstallationStatus(ctx, me.tenantId);
    const errors =
      s.kind === "connected" &&
      [
        s.notifyChannelError,
        s.staleReminderChannelError,
        s.bookingReviewChannelError,
        s.leadGenNotifyChannelError,
        s.eodReportChannelError,
      ].some(Boolean);
    push(
      "slack",
      s.kind === "not_connected"
        ? "unknown"
        : s.status !== "active"
          ? "error"
          : errors
            ? "warning"
            : "ok",
      s.kind === "not_connected"
        ? ["not_connected"]
        : s.status !== "active"
          ? ["reconnect_required"]
          : errors
            ? ["channel_delivery_failed"]
            : [],
      s.kind === "connected" ? (s.lastRefreshedAt ?? s.installedAt) : null,
      "/workspace/settings",
    );
  }
  if (wants("fathom")) {
    const configured = fathomConfigured();
    const reads = createLiveReadState(ctx);
    const { rows: closers, capped } = await closerConnectionRows(ctx, me.tenantId, reads);
    const reasons = [];
    // The same recording rate Settings and magnus_setup show.
    let lowRate = false;
    let ratePartial = false;
    const now = Date.now();
    for (const { user, connection } of closers) {
      if (connection?.status !== "active") continue;
      const rate = await closerRecordingRate(ctx, {
        tenantId: me.tenantId,
        userId: user._id,
        connection,
        now,
        state: reads,
      });
      lowRate ||= isLowRecordingRate(rate);
      ratePartial ||= rate.partial;
    }
    if (!configured) reasons.push("not_configured");
    if (closers.some(({ connection }) => !connection || connection.status === "disconnected" || connection.status === "disconnecting"))
      reasons.push("closers_not_connected");
    if (closers.some(({ connection }) => connection?.status === "needs_reconnect"))
      reasons.push("reconnect_required");
    if (closers.some(({ connection }) => connection?.status === "active" && connection.candidate && !connection.candidateBlockedReason))
      reasons.push("waiting_for_approval");
    if (closers.some(({ connection }) => connection?.status === "active" && connection.candidateBlockedReason))
      reasons.push("approval_blocked");
    if (closers.some(({ connection }) => connection?.status === "active" && connection.approvalInvalid))
      reasons.push("approval_no_longer_valid");
    // A failing sync, or one that hasn't caught up in 90 minutes.
    if (
      closers.some(
        ({ connection }) =>
          connection?.status === "active" &&
          (connection.lastErrorCode?.startsWith("sync_") ||
            // Measured from the connect until the first sync finishes.
            now - (connection.lastSyncedAt ?? connection.connectedAt ?? now) > 90 * 60_000),
      )
    )
      reasons.push("sync_error");
    if (lowRate) reasons.push("low_recording_rate");
    if (capped || ratePartial) reasons.push("partial_settings");
    const observedAt = closers.reduce<number | null>((latest, { connection }) => {
      const dates = [connection?.lastWebhookAt, connection?.lastSyncedAt, connection?.statusChangedAt, connection?.connectedAt];
      for (const at of dates) {
        if (at !== undefined && (latest === null || at > latest)) latest = at;
      }
      return latest;
    }, null);
    push(
      "fathom",
      !configured ? "unknown" : reasons.length ? "warning" : "ok",
      reasons,
      observedAt,
      "/workspace/settings/fathom",
    );
  }
  if (wants("booking_deliveries") || wants("projections")) {
    const work = await buildWorkHealth(ctx, me.tenantId);
    if (wants("booking_deliveries")) {
      const issues = await buildBookingHealthIssues(ctx, me.tenantId);
      const failed = work.queues.some(
        (q) => q.kind === "webhooks:failed" && q.count > 0,
      );
      const held = issues.some(issue=>issue.issue==="bookings_held") || work.queues.some(
        (q) => q.kind === "webhooks:blocked" && q.count > 0,
      );
      const stale = issues.some(
        (issue) => issue.severity === "error" && issue.issue !== "delivery_failed",
      );
      push(
        "booking_deliveries",
        failed || stale
          ? "error"
          : held || work.queues.some((q) => q.kind === "webhooks:queued" && q.count)
            ? "warning"
            : "ok",
        [
          ...(failed ? ["delivery_failed"] : []),
          ...(stale ? ["delivery_queued_too_long"] : []),
          ...(held ? ["bookings_held"] : []),
        ],
        Date.now(),
        "/workspace/operations",
      );
    }
    if (wants("projections")) {
      const failed = work.queues.some(
        (q) =>
          !q.kind.startsWith("webhooks:") &&
          q.kind.endsWith(":failed") &&
          q.count > 0,
      );
      const queued = work.queues.some(
        (q) => !q.kind.startsWith("webhooks:") && q.count > 0,
      );
      push(
        "projections",
        failed
          ? "error"
          : !work.verified
            ? "unknown"
            : queued
              ? "warning"
              : "ok",
        failed
          ? ["projection_failed"]
          : !work.verified
            ? ["projection_not_verified"]
            : queued
              ? ["projection_pending"]
              : [],
        Date.now(),
        "/workspace/operations",
      );
    }
  }
  let freshness = null;
  if (wants("report_freshness")) {
    const sync = await readSyncRow(ctx);
    const lastSyncEndedAt = sync?.lastSyncEndedAt ?? null;
    freshness = {
      asOf: sync?.watermark ?? null,
      lastSyncEndedAt,
      nextExpectedRefresh:
        lastSyncEndedAt === null ? null : lastSyncEndedAt + 6 * 3600_000,
    };
    push(
      "report_freshness",
      lastSyncEndedAt === null
        ? "unknown"
        : Date.now() > lastSyncEndedAt + 6 * 3600_000
          ? "warning"
          : "ok",
      lastSyncEndedAt === null
        ? ["no_sync_observed"]
        : Date.now() > lastSyncEndedAt + 6 * 3600_000
          ? ["refresh_overdue"]
          : [],
      lastSyncEndedAt,
      "/workspace/reports/scorecard",
    );
  }
  if (wants("sign_in"))
    push(
      "sign_in",
      "unknown",
      ["workos_not_observed"],
      null,
      "/workspace/settings",
    );
  return {
    rows,
    freshness: freshness
      ? {
          asOf:
            freshness.asOf === null
              ? null
              : formatLocal(freshness.asOf, me.timeZone),
          lastSyncEndedAt:
            freshness.lastSyncEndedAt === null
              ? null
              : formatLocal(freshness.lastSyncEndedAt, me.timeZone),
          nextExpectedRefresh:
            freshness.nextExpectedRefresh === null
              ? null
              : formatLocal(freshness.nextExpectedRefresh, me.timeZone),
        }
      : null,
    timeZone: me.timeZone,
  };
}
export const freshnessValidator = v.union(
  v.null(),
  v.object({
    asOf: v.union(v.string(), v.null()),
    lastSyncEndedAt: v.union(v.string(), v.null()),
    nextExpectedRefresh: v.union(v.string(), v.null()),
  }),
);
export const run = internalQuery({
  args: { caller: mcpCallerValidator, ...healthArgs },
  returns: v.object({
    rows: v.array(healthRowValidator),
    freshness: freshnessValidator,
    timeZone: v.string(),
  }),
  handler: async (ctx, { caller, area }) => {
    const me = await requireMcpAdmin(ctx, caller);
    return await buildHealth(ctx, me, area);
  },
});
