"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { plural } from "@/app/workspace/team/_components/team-ui";
import { Button } from "@/components/ui/button";

/** Under the closer's Needs outcome: how many of their recordings wait for them. Nothing when none do. */
export function RecordingsToCheck() {
  const result = useQuery(api.fathom.review.queue, {});
  const count = result?.recordings.length ?? 0;
  if (!result || (count === 0 && !result.capped)) return null;
  return (
    <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-t px-4 py-2">
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-semibold">{result.capped ? `${count}+ recordings` : plural(count, "recording")}</span>{" "}
        <span className="text-muted-foreground">to match to your calls</span>
      </p>
      <Button asChild size="sm" variant="outline">
        <Link href="/workspace/closer/recordings">Check</Link>
      </Button>
    </div>
  );
}
