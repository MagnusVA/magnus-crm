"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { CARD } from "@/app/workspace/team/_components/team-ui";
import { SETTINGS_ROOT } from "@/app/workspace/settings/_components/settings-ui";
import { SecondOpinionSettingsRow } from "@/components/second-opinion/settings-row";
import { usePageTitle } from "@/hooks/use-page-title";
import { CHECKS_LINE, FathomPageBand } from "./fathom-page-band";
import { FathomChecksSkeleton } from "./fathom-page-skeleton";
import { FathomSplitCard } from "./fathom-split-card";

/** Fathom → Automatic checks: who splits recordings that hold several calls, and the second opinion. */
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
          <section aria-label="Second opinion" className={CARD}>
            <SecondOpinionSettingsRow fathomConnected={settings.connectedCount > 0} />
          </section>
        </SectionErrorBoundary>
      </div>
    </div>
  );
}
