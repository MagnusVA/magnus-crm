"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useQuery } from "convex/react";
import { ArrowRightIcon, PauseCircleIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { useBreadcrumbTrail } from "@/hooks/use-breadcrumbs";
import { PROVIDER_NAME, bookingView, sectionFromPath, sectionHref, sectionLabel } from "@/lib/booking-setup/navigation";
import { BookingBand } from "./booking-band";
import { BookingSections, BookingViewContext } from "./booking-sections";
import { BookingPageSkeleton } from "./booking-page-skeleton";

const CalvanaWorkspace = dynamic(() => import("./calvana/workspace"), { loading: BookingPageSkeleton });

export function BookingWorkspace({ children }: { children: React.ReactNode }) {
  const status = useQuery(api.calvana.settings.status, {});
  const pathname = usePathname();
  const search = useSearchParams();
  const section = sectionFromPath(pathname);
  const providers = section === "providers";
  const selected = status?.selected ?? "calendly";
  const { provider, preview } = bookingView(pathname, search, selected);

  useBreadcrumbTrail([
    { label: "Home", href: "/workspace" },
    { label: "Booking", href: sectionHref("coverage", preview ? provider : null) },
    ...(section === "coverage" ? [] : [{ label: sectionLabel(section, provider), href: sectionHref(section, preview ? provider : null) }]),
  ]);
  if (!status) return <BookingPageSkeleton />;

  const needsAttention = !!(status.paused || status.calendly.deliveryGapAt || status.calvana?.syncError ||
    status.held.length || status.cancellations.length || !status[selected]?.ready);
  // Readiness covers the whole setup for a switch. An active provider can
  // keep using each approved form while another still needs attention.
  const canIssue = !preview && !status.paused &&
    (provider === "calvana" ? !!status.calvana?.portalForms.length : status.calendly.connected);
  return (
    <BookingViewContext value={{ provider, preview, canIssue, needsAttention }}>
      {providers ? (
        <>
          <header className="overflow-hidden rounded-xl bg-board px-4 pt-4 text-board-foreground @lg:px-[18px]">
            <h1 className="text-[26px] leading-tight font-semibold tracking-tight">Booking providers</h1>
            <p className="pt-1 pb-4 text-[13px] leading-5 text-board-muted">
              Connect a scheduler and choose where new bookings go. Existing invitations stay with their original provider.
            </p>
            <BookingSections section={section} />
          </header>
          {children}
        </>
      ) : (
        <>
          {preview || status.paused ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-4 py-2.5 text-[13px]">
              {status.paused && <PauseCircleIcon aria-hidden className="size-4 text-warning-ink" />}
              <span className="min-w-0 flex-[1_1_18rem]">
                {preview && <strong className="font-semibold">Editing {PROVIDER_NAME[provider]} setup. </strong>}
                {status.paused ? "New bookings are paused." : `New bookings still use ${PROVIDER_NAME[selected]}.`}
                {preview && section === "portal" && " Portal access and campaigns are shared across providers."}
                {preview && (section === "coverage" || section === "event-types" || section === "closer-links") &&
                  " Program edits apply to both providers."}
              </span>
              {preview && (
                <Link href={sectionHref(section)} className="font-semibold text-primary-ink hover:underline">
                  View {PROVIDER_NAME[selected]}
                </Link>
              )}
              <Link href={sectionHref("providers", provider)} className="ml-auto inline-flex items-center gap-1 font-semibold text-primary-ink hover:underline">
                Manage providers <ArrowRightIcon aria-hidden className="size-3.5" />
              </Link>
            </div>
          ) : null}
          {provider === "calvana" ? (
            <CalvanaWorkspace section={section} status={status} />
          ) : (
            <>
              <BookingBand />
              {children}
            </>
          )}
        </>
      )}
    </BookingViewContext>
  );
}
