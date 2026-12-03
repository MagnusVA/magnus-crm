import { requireRole } from "@/lib/auth";
import { FathomChecksPageClient } from "../_components/fathom-checks-page-client";

export const instant = false;

/** What Magnus works out from recordings by itself: splitting long ones, and the second opinion. */
export default async function FathomChecksPage() {
  await requireRole(["tenant_master", "tenant_admin"]);
  return <FathomChecksPageClient />;
}
