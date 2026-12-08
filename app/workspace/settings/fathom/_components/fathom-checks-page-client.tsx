"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { SETTINGS_ROOT } from "@/app/workspace/settings/_components/settings-ui";
import { SecondOpinionSettingsRow } from "@/components/second-opinion/settings-row";
import { usePageTitle } from "@/hooks/use-page-title";
import { CHECKS_LINE, FathomPageBand } from "./fathom-page-band";
import { FathomNonSalesCard } from "./fathom-non-sales-card";
import { FathomChecksSkeleton } from "./fathom-page-skeleton";
import { FathomSplitCard } from "./fathom-split-card";

/** Fathom → Automatic checks: who splits recordings that hold several calls, the second opinion, and the never-a-sales-call list. */
export function FathomChecksPageClient() {
  usePageTitle("Automatic checks · Fathom");
  const settings = useQuery(api.fathom.closerConnections.settings, {});
  if (!settings) return <FathomChecksSkeleton />;
  return (
    <div className={SETTINGS_ROOT}>
      <FathomPageBand current="Automatic checks" description={CHECKS_LINE} />
      <div className="grid gap-3.5 @4xl:grid-cols-2 @4xl:items-start">
        <SectionErrorBoundary sectionName="Recordings with several calls">
          <FathomSplitCard />
        </SectionErrorBoundary>
        <SectionErrorBoundary sectionName="Second opinion">
          <SecondOpinionSettingsRow fathomConnected={settings.connectedCount > 0} />
        </SectionErrorBoundary>
        <SectionErrorBoundary sectionName="Never a sales call">
          <FathomNonSalesCard />
        </SectionErrorBoundary>
      </div>
    </div>
  );
}
