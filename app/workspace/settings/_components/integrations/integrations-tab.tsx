"use client";

import { useQuery, type Preloaded } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useRole } from "@/components/auth/role-context";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { CallInsightsIntegrationCard } from "@/components/call-insights/integration-card";
import { FathomIntegrationCard } from "@/components/fathom/fathom-integration-card";
import { IntegrationCardSkeleton } from "../settings-skeleton";
import { AiAssistantsCard } from "./ai-assistants-card";
import { ApiKeysCard } from "./api-keys-card";
import { BookingProviderCard } from "./booking-provider-card";
import { CalvanaConnection } from "./booking-provider-calvana";
import { CalendlyConnection } from "./calendly-connection";
import { calendlyConnected, type CalendlyStatus } from "./integration-status";
import { SlackIntegrationCard } from "./slack-integration-card";

/**
 * Booking provider full width on top, then Calendly and Slack side by side
 * from `@4xl` (each at its own height), Calvana full width (above them when it
 * takes new bookings), then Fathom and AI assistants, Call insights and API
 * keys full width; one column narrower.
 */
export function IntegrationsTab({
  preloadedSlackStatus,
  calendlyStatus,
}: {
  preloadedSlackStatus: Preloaded<typeof api.slack.channels.getInstallationStatus>;
  /** `undefined` while loading; the page reads it once for the card and the band. */
  calendlyStatus: CalendlyStatus | null | undefined;
}) {
  const { hasPermission } = useRole();
  const canManage = hasPermission("settings:manage");
  const providerStatus = useQuery(api.calvana.settings.status, canManage ? {} : "skip");
  const calvanaSelected = providerStatus?.selected === "calvana";
  const calendlyFirst =
    !calvanaSelected &&
    (calendlyStatus === null || (calendlyStatus !== undefined && !calendlyConnected(calendlyStatus)));

  const calvana = canManage ? (
    <div className="min-w-0 @4xl:col-span-2">
      <SectionErrorBoundary sectionName="Calvana connection">
        {providerStatus === undefined ? (
          <IntegrationCardSkeleton label="Loading Calvana connection" />
        ) : (
          <CalvanaConnection status={providerStatus} />
        )}
      </SectionErrorBoundary>
    </div>
  ) : null;

  return (
    <div className="grid gap-3.5 @4xl:grid-cols-2 @4xl:items-start">
      {canManage ? (
        <div className="min-w-0 @4xl:col-span-2">
          <SectionErrorBoundary sectionName="Booking provider">
            {providerStatus === undefined ? (
              <IntegrationCardSkeleton label="Loading booking provider" groups={[2, 1]} />
            ) : (
              <BookingProviderCard status={providerStatus} />
            )}
          </SectionErrorBoundary>
        </div>
      ) : null}
      {calvanaSelected ? calvana : null}
      <SectionErrorBoundary sectionName="Calendly connection">
        {calendlyStatus === undefined ? (
          <IntegrationCardSkeleton label="Loading Calendly connection" />
        ) : (
          <CalendlyConnection connectionStatus={calendlyStatus} optional={calvanaSelected} />
        )}
      </SectionErrorBoundary>
      <SectionErrorBoundary sectionName="Slack integration">
        {/* One lime action at a time: Calendly first, then Slack. */}
        <SlackIntegrationCard
          preloadedStatus={preloadedSlackStatus}
          calendlyFirst={calendlyFirst}
        />
      </SectionErrorBoundary>
      {calvanaSelected ? null : calvana}
      <SectionErrorBoundary sectionName="Fathom">
        <FathomIntegrationCard />
      </SectionErrorBoundary>
      <SectionErrorBoundary sectionName="AI assistants">
        <AiAssistantsCard />
      </SectionErrorBoundary>
      <div className="min-w-0 @4xl:col-span-2">
        <SectionErrorBoundary sectionName="Call insights">
          <CallInsightsIntegrationCard />
        </SectionErrorBoundary>
      </div>
      <div className="min-w-0 @4xl:col-span-2">
        <SectionErrorBoundary sectionName="API keys">
          <ApiKeysCard />
        </SectionErrorBoundary>
      </div>
    </div>
  );
}
