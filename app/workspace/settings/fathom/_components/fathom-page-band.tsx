import type { ReactNode } from "react";
import { PageBand } from "@/app/workspace/_components/page-band";

/** The band: what the page is for, then the rate's window (" Last 14 completed business days · …"), and the floor's figures on the right. */
export function FathomPageBand({ windowLabel, figures }: { windowLabel?: ReactNode; figures?: ReactNode }) {
  return (
    <PageBand
      title="Fathom"
      description={
        <>
          Each closer connects their own Fathom from Profile.
          {windowLabel}
        </>
      }
      back={{ href: "/workspace/settings?tab=integrations", label: "Settings" }}
      actions={figures ? <div className="min-h-[62px] self-end">{figures}</div> : null}
    />
  );
}
