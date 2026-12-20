import { Suspense } from "react";
import { requirePermission } from "@/lib/auth";
import ReportsLoading from "../loading";
import { CalvanaPageClient } from "./_components/calvana-page-client";

export const instant = false;

// Calvana's own analytics for the whole Calvana workspace, read through on
// demand. Own-report access isn't enough: the page needs reports:view, and
// every read checks it again on the server.
export default async function CalvanaReportPage() {
  await requirePermission("reports:view");

  return (
    <Suspense fallback={<ReportsLoading />}>
      <CalvanaPageClient />
    </Suspense>
  );
}
