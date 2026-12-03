import { SkeletonExit } from "@/components/page-transitions";
import { FathomChecksSkeleton } from "../_components/fathom-page-skeleton";

export default function FathomChecksLoading() {
  return (
    <SkeletonExit>
      <FathomChecksSkeleton />
    </SkeletonExit>
  );
}
