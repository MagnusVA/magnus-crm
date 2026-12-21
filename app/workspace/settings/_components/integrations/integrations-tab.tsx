"use client";

import type { Preloaded } from "convex/react";
import type { api } from "@/convex/_generated/api";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { CallInsightsIntegrationCard } from "@/components/call-insights/integration-card";
import { FathomIntegrationCard } from "@/components/fathom/fathom-integration-card";
import { AiAssistantsCard } from "./ai-assistants-card";
import { ApiKeysCard } from "./api-keys-card";
import { SlackIntegrationCard } from "./slack-integration-card";

export function IntegrationsTab({
  preloadedSlackStatus,
}: {
  preloadedSlackStatus: Preloaded<typeof api.slack.channels.getInstallationStatus>;
}) {
  return (
    <div className="grid gap-3.5 @4xl:grid-cols-2 @4xl:items-start">
      <SectionErrorBoundary sectionName="Slack integration">
        <SlackIntegrationCard preloadedStatus={preloadedSlackStatus} />
      </SectionErrorBoundary>
      <SectionErrorBoundary sectionName="Fathom">
        <FathomIntegrationCard />
      </SectionErrorBoundary>
      <SectionErrorBoundary sectionName="AI assistants">
        <AiAssistantsCard />
      </SectionErrorBoundary>
      <SectionErrorBoundary sectionName="Call insights">
        <CallInsightsIntegrationCard />
      </SectionErrorBoundary>
      <div className="min-w-0 @4xl:col-span-2">
        <SectionErrorBoundary sectionName="API keys">
          <ApiKeysCard />
        </SectionErrorBoundary>
      </div>
    </div>
  );
}
