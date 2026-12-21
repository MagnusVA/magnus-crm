import { redirect } from "next/navigation";
import { preloadQuery } from "@/lib/convex-server-reads";
import { api } from "@/convex/_generated/api";
import { requireRole } from "@/lib/auth";
import { SettingsPageClient } from "./_components/settings-page-client";
import { ContentReveal } from "@/components/page-transitions";

export const instant = false;

function firstString(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const tab = firstString(params.tab);
  // Legacy deep links to tabs that moved out of Settings.
  if (tab === "attribution") {
    redirect("/workspace/team/teams");
  }
  // Event types and programs moved to Booking setup.
  if (tab === "event-types" || tab === "field-mappings") {
    redirect("/workspace/booking/event-types?setup=calendly");
  }
  if (tab === "programs") {
    redirect("/workspace/booking");
  }
  if (tab === "schedules") {
    redirect("/workspace/operations/booked-calls");
  }

  const { session } = await requireRole(["tenant_master", "tenant_admin"]);
  if (tab === "booking" || tab === "calendly") {
    const provider = tab === "calendly" ? "calendly" : firstString(params.provider);
    const next = new URLSearchParams();
    if (provider === "calendly" || provider === "calvana") next.set("provider", provider);
    // A reconnect started before the move still returns to this URL.
    for (const key of ["calendly", "calendlyError"]) {
      const value = firstString(params[key]);
      if (value) next.set(key, value);
    }
    redirect(`/workspace/booking/providers${next.size ? `?${next.toString()}` : ""}`);
  }

  const preloadedSlackStatus = await preloadQuery(
    api.slack.channels.getInstallationStatus,
    {},
    { token: session.accessToken },
  );

  return (
    <ContentReveal>
      <SettingsPageClient preloadedSlackStatus={preloadedSlackStatus} />
    </ContentReveal>
  );
}
