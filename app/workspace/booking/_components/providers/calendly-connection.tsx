"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useAction } from "convex/react";
import { ArrowRightIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { CARD, CardHead, HelpTip, LABEL } from "@/app/workspace/team/_components/team-ui";
import { useNow } from "@/hooks/use-now";
import {
  formatCalendlyLastRefresh,
  formatCalendlyTokenExpiry,
  getCalendlyTokenTiming,
} from "@/lib/calendly-connection-status";
import { hostCheckWarning } from "@/lib/booking-setup/host-check";
import { getErrorMessage } from "@/lib/errors";
import posthog from "@/lib/posthog-browser";
import { ActionRow, FACT_FIGURE, Fact, Facts, NoteLine, StatusWord, type Tone } from "@/app/workspace/settings/_components/settings-ui";
import { calendlyState, calendlyWebhookReady, type CalendlyStatus } from "@/app/workspace/settings/_components/integrations/integration-status";

const SYNC_RESULT: Record<
  NonNullable<CalendlyStatus["lastEventTypeSyncStatus"]>,
  { word: string; tone: Tone }
> = {
  success: { word: "Synced", tone: "muted" },
  failed: { word: "Failed", tone: "danger" },
  skipped: { word: "Skipped", tone: "muted" },
};

// Event types are set up on the booking page. `setup=calendly` opens the
// Calendly setup there even while Calvana takes new bookings.
const EVENT_TYPES_HREF = "/workspace/booking/event-types?setup=calendly";
const TEAM_HREF = "/workspace/team";
const RETURN_TO = "/workspace/booking/providers?provider=calendly";

function FocusRow({
  title,
  tip,
  actions,
  children,
}: {
  title: string;
  tip?: ReactNode;
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-x-6 gap-y-2.5 border-b border-border px-4 py-3.5 @2xl:grid-cols-[minmax(0,1fr)_auto] @2xl:items-start">
      <div className="grid min-w-0 gap-1">
        <h3 className="text-sm font-semibold">{tip ? <HelpTip tip={tip}>{title}</HelpTip> : title}</h3>
        {children}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 @2xl:justify-end">{actions}</div>
    </div>
  );
}

function OpenLink({ href, children }: { href: string; children: string }) {
  return (
    <Button asChild variant="ghost" size="sm">
      <Link href={href}>
        {children}
        <ArrowRightIcon data-icon="inline-end" aria-hidden />
      </Link>
    </Button>
  );
}

/** Calendly stays manageable while Calvana handles new bookings. */
export function CalendlyConnection({
  connectionStatus,
  optional = false,
}: {
  connectionStatus: CalendlyStatus | null;
  optional?: boolean;
}) {
  const refreshToken = useAction(api.calendly.tokens.refreshMyTenantToken);
  const syncMembers = useAction(api.calendly.orgMembers.syncMyTenantMembers);
  const syncEventTypes = useAction(api.calendly.eventTypes.syncMyTenantEventTypes);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isSyncingEventTypes, setIsSyncingEventTypes] = useState(false);
  const now = useNow();

  if (!connectionStatus) {
    return null;
  }

  const state = calendlyState(connectionStatus, now);
  const isConnected = state.connected;
  const { isExpired, isExpiringSoon } = getCalendlyTokenTiming(connectionStatus.tokenExpiresAt, now);

  const handleRefreshToken = async () => {
    setIsRefreshing(true);
    try {
      const result = await refreshToken();
      if (result.refreshed) {
        toast.success("Token refreshed successfully");
      } else {
        toast.info(result.reason ?? "Token refresh skipped");
      }
    } catch (error) {
      toast.error(getErrorMessage(error, "Failed to refresh token"));
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleSyncMembers = async () => {
    setIsSyncing(true);
    try {
      const result = await syncMembers();
      if (result.reason) {
        toast.error(`Sync skipped: ${result.reason.replace(/_/g, " ")}`);
      } else {
        toast.success(
          `Synced ${result.synced} member${result.synced !== 1 ? "s" : ""}${result.deleted > 0 ? `, removed ${result.deleted} stale` : ""}`,
        );
      }
      posthog.capture("calendly_members_synced", {
        synced: result.synced,
        deleted: result.deleted,
        reason: result.reason ?? null,
      });
    } catch (error) {
      toast.error(getErrorMessage(error, "Failed to sync members"));
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSyncEventTypes = async () => {
    setIsSyncingEventTypes(true);
    try {
      const result = await syncEventTypes();
      posthog.capture("calendly_event_types_synced", result);

      if (result.status === "skipped") {
        toast.info("An event type sync is already running.");
        return;
      }

      const synced = `Synced ${result.totalSeen} event types: ${result.created} new, ${result.updated} updated.`;
      const unconfirmed = result.hostsUnverified + result.hostsUnchecked;
      if (unconfirmed > 0) toast.warning(synced, { description: hostCheckWarning(unconfirmed) });
      else toast.success(synced);
    } catch (error) {
      toast.error(getErrorMessage(error, "Failed to sync event types"));
    } finally {
      setIsSyncingEventTypes(false);
    }
  };

  const handleReconnect = () => {
    posthog.capture("calendly_reconnected", {
      was_connected: isConnected,
      needs_reconnect: connectionStatus.needsReconnect,
    });
    const params = new URLSearchParams({
      tenantId: connectionStatus.tenantId,
      mode: "reconnect",
      returnTo: RETURN_TO,
    });
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- /api/calendly/start is a route handler and needs a full page load
    window.location.href = `/api/calendly/start?${params.toString()}`;
  };

  const isEventTypeSyncing = isSyncingEventTypes || connectionStatus.eventTypeSyncInProgress;
  const syncSummary = connectionStatus.lastEventTypeSyncSummary;
  const syncResult = connectionStatus.lastEventTypeSyncStatus
    ? SYNC_RESULT[connectionStatus.lastEventTypeSyncStatus]
    : null;
  const webhookReady = calendlyWebhookReady(connectionStatus);
  const connectionNeedsWork = !webhookReady || isExpired;

  return (
    <section aria-label="Calendly" className={CARD}>
      <CardHead title="Calendly">
        <StatusWord tone={optional && !isConnected ? "muted" : state.tone}>{state.word}</StatusWord>
      </CardHead>

      {!isConnected ? (
        <>
          <div className="px-4 py-3">
            <NoteLine>
              {connectionStatus.needsReconnect
                ? optional
                  ? "Magnus lost access to your Calendly account. Reconnect it to keep earlier Calendly invitations in sync or to switch back."
                  : "Magnus lost access to your Calendly account. Reconnect it to keep receiving bookings, members and event types."
                : optional
                  ? "Calvana takes new bookings. Connect Calendly to keep earlier Calendly invitations in sync or to switch back later."
                  : "Bookings, members and event types come from Calendly. Connect it to start receiving meetings."}
            </NoteLine>
          </div>
          <ActionRow>
            <Button
              size="sm"
              variant={optional ? "outline" : "default"}
              className={optional ? undefined : "font-semibold"}
              onClick={handleReconnect}
            >
              {connectionStatus.needsReconnect ? "Reconnect Calendly" : "Connect Calendly"}
            </Button>
          </ActionRow>
        </>
      ) : (
        <>
          <FocusRow
            title="Event types"
            tip="When Magnus last read your Calendly event types, and what it found. Programs and hosts for each event type are set on the booking page."
            actions={
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleSyncEventTypes}
                  disabled={isEventTypeSyncing}
                >
                  {isEventTypeSyncing ? <Spinner data-icon="inline-start" /> : null}
                  <TranslatableText>
                    {isEventTypeSyncing ? "Syncing event types…" : "Sync event types"}
                  </TranslatableText>
                </Button>
                <OpenLink href={EVENT_TYPES_HREF}>Event types and programs</OpenLink>
              </>
            }
          >
            <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
              {connectionStatus.lastEventTypeSyncCompletedAt ? (
                <span>
                  <span className="text-[13px] text-muted-foreground">Last sync </span>
                  <span className={FACT_FIGURE}>
                    {formatCalendlyLastRefresh(connectionStatus.lastEventTypeSyncCompletedAt, now)}
                  </span>
                </span>
              ) : (
                <span className="text-[13px] text-muted-foreground">Never synced</span>
              )}
              {isEventTypeSyncing ? (
                <StatusWord tone="muted">Syncing</StatusWord>
              ) : syncResult ? (
                <StatusWord tone={syncResult.tone}>{syncResult.word}</StatusWord>
              ) : null}
              {connectionStatus.lastEventTypeSyncCount !== null ? (
                <span className="text-[13px] text-muted-foreground">
                  <span className="font-condensed text-[14px] text-foreground tabular-nums">
                    {connectionStatus.lastEventTypeSyncCount}
                  </span>{" "}
                  event types
                </span>
              ) : null}
            </p>
            {syncSummary ? (
              <NoteLine>
                <HelpTip tip="What the last sync changed. Not returned: event types Calendly no longer lists for your organization.">
                  Last changes
                </HelpTip>{" "}
                <span className="font-condensed text-[14px] text-foreground tabular-nums">
                  {syncSummary.created} new · {syncSummary.updated} updated
                </span>{" "}
                · {syncSummary.inactive} inactive, {syncSummary.deleted} deleted, {syncSummary.notReturned}{" "}
                not returned
              </NoteLine>
            ) : null}
            {connectionStatus.lastEventTypeSyncError ? (
              <NoteLine tone="danger" role="alert">
                {connectionStatus.lastEventTypeSyncError}
              </NoteLine>
            ) : null}
          </FocusRow>

          <FocusRow
            title="Team"
            tip="Magnus reads your Calendly organization members so each closer can be linked to their Calendly host."
            actions={
              <>
                <Button variant="outline" size="sm" onClick={handleSyncMembers} disabled={isSyncing}>
                  {isSyncing ? <Spinner data-icon="inline-start" /> : null}
                  <TranslatableText>{isSyncing ? "Syncing members…" : "Sync members"}</TranslatableText>
                </Button>
                <OpenLink href={TEAM_HREF}>Team</OpenLink>
              </>
            }
          >
            <NoteLine>
              Sync members after someone joins or leaves your Calendly organization, then link closers to
              their Calendly host on the Team page.
            </NoteLine>
          </FocusRow>

          <div className="bg-background/60">
            <h3 className={`${LABEL} px-4 pt-3 pb-1`}>Connection</h3>
            <Facts>
              {connectionStatus.tokenExpiresAt !== null ? (
                <Fact
                  label="Token expires"
                  tip="Magnus refreshes the Calendly token on its own before it expires. Refresh token does it now."
                >
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    <span className={FACT_FIGURE}>
                      {formatCalendlyTokenExpiry(connectionStatus.tokenExpiresAt, now)}
                    </span>
                    {isExpired ? <StatusWord tone="danger">Expired</StatusWord> : null}
                    {isExpiringSoon ? <StatusWord tone="warning">Expiring soon</StatusWord> : null}
                  </span>
                </Fact>
              ) : null}
              {connectionStatus.tokenExpiresAt !== null && connectionStatus.lastTokenRefresh !== null ? (
                <Fact label="Last refresh">
                  <span className={FACT_FIGURE}>
                    {formatCalendlyLastRefresh(connectionStatus.lastTokenRefresh, now)}
                  </span>
                </Fact>
              ) : null}
              <Fact
                label="Webhook"
                tip="Calendly tells Magnus about each booking and cancellation through this webhook. Reconnecting sets it up again."
              >
                {webhookReady ? (
                  <span>Receiving bookings</span>
                ) : (
                  <span className="text-warning-ink">
                    Not set up. Reconnect Calendly to receive bookings.
                  </span>
                )}
              </Fact>
            </Facts>
            <ActionRow>
              <Button variant="outline" size="sm" onClick={handleRefreshToken} disabled={isRefreshing}>
                {isRefreshing ? <Spinner data-icon="inline-start" /> : null}
                <TranslatableText>{isRefreshing ? "Refreshing…" : "Refresh token"}</TranslatableText>
              </Button>
              <Button
                variant={connectionNeedsWork ? "outline" : "ghost"}
                size="sm"
                className="ml-auto"
                onClick={handleReconnect}
              >
                Reconnect
              </Button>
            </ActionRow>
          </div>
        </>
      )}
    </section>
  );
}
