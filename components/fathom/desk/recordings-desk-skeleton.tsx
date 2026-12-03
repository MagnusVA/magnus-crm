import { PageBand } from "@/app/workspace/_components/page-band";
import { CARD } from "@/app/workspace/team/_components/team-ui";
import { Skeleton } from "@/components/ui/skeleton";

/** The page root: the container the desk folds by. */
export const DESK_ROOT = "@container mx-auto flex w-full max-w-[1500px] min-w-0 flex-col gap-3.5 pb-6 short:gap-3";

/** The desk while it loads: the band with its tabs, the queue and the open recording. */
export function RecordingsDeskSkeleton() {
  return (
    <div className={DESK_ROOT} role="status" aria-label="Loading recordings to check">
      <PageBand
        title="Recordings"
        description="Calls Fathom recorded that Magnus couldn't place on its own. Answer one question about each."
        actions={<div className="h-[62px]" aria-hidden="true" />}
      >
        <div className="-mx-4 h-[41px] border-t border-board-line @lg:-mx-[18px]" />
      </PageBand>
      <div className="grid items-start gap-3.5 @4xl:grid-cols-[17rem_minmax(0,1fr)] @6xl:grid-cols-[19rem_minmax(0,1fr)]">
        <div className={CARD}>
          <div className="border-b border-border px-5 py-3">
            <Skeleton className="h-6 w-72 max-w-full" />
            <Skeleton className="mt-2 h-4 w-48" />
          </div>
          <div className="grid gap-5 px-5 py-4 @6xl:grid-cols-2">
            <Skeleton className="h-64" />
            <Skeleton className="h-64" />
          </div>
        </div>
        <div className={`${CARD} @4xl:order-first`}>
          {Array.from({ length: 7 }, (_, index) => (
            <div key={index} className="flex flex-col gap-1.5 border-b border-border px-4 py-2.5 last:border-b-0">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
