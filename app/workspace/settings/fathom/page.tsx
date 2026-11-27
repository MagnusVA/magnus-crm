import { requireRole } from "@/lib/auth";
import { FathomPageClient } from "./_components/fathom-page-client";

export const instant = false;

/** Fathom's own settings page: every closer's Fathom and recording rate, recordings to assign and the second opinion. */
export default async function FathomSettingsPage() {
  await requireRole(["tenant_master", "tenant_admin"]);
  return <FathomPageClient />;
}
