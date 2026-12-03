import { Skeleton } from "@/components/ui/skeleton";
import { CARD } from "@/app/workspace/team/_components/team-ui";
import { IntegrationCardSkeleton } from "@/app/workspace/settings/_components/settings-skeleton";
import { SETTINGS_ROOT } from "@/app/workspace/settings/_components/settings-ui";
import { FathomPageBand } from "./fathom-page-band";

/** The closers table while it loads: title row, the ruled note, then 44px rows. */
export function ClosersCardSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading closers" className={CARD}>
      <div className="flex min-h-11 items-center gap-2.5 border-b border-border px-4 py-2">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-3.5 w-40" />
      </div>
      <div className="border-b border-border px-4 py-2.5">
        <Skeleton className="h-3.5 w-full max-w-[520px]" />
      </div>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex min-h-11 items-center gap-4 border-b border-border px-4 py-2 last:border-b-0">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-44" />
          </div>
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="hidden h-4 w-24 @3xl:block" />
          <Skeleton className="hidden h-4 w-16 @3xl:block" />
          <Skeleton className="hidden h-5 w-28 @3xl:block" />
        </div>
      ))}
    </div>
  );
}

/** Settings → Fathom while it loads: the band, the closers table, then recordings, splitting and the second opinion. */
export function FathomPageSkeleton() {
  return (
    <div className={SETTINGS_ROOT} role="status" aria-label="Loading Fathom settings">
      <FathomPageBand />
      <ClosersCardSkeleton />
      <div className="grid gap-3.5 @4xl:grid-cols-2 @4xl:items-start">
        <IntegrationCardSkeleton label="Loading recordings without a meeting" groups={[2]} />
        <div className="flex min-w-0 flex-col gap-3.5">
          <IntegrationCardSkeleton label="Loading recordings with several calls" groups={[3, 2]} />
          <IntegrationCardSkeleton label="Loading second opinion" groups={[2]} />
        </div>
      </div>
    </div>
  );
}
