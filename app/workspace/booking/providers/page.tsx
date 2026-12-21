"use client";

import { useQuery } from "convex/react";
import { useSearchParams } from "next/navigation";
import { api } from "@/convex/_generated/api";
import { usePageTitle } from "@/hooks/use-page-title";
import { providerFromParam, sectionHref } from "@/lib/booking-setup/navigation";
import { useBookingStatus } from "../_components/booking-sections";
import { BookingPageSkeleton } from "../_components/booking-page-skeleton";
import { BookingProviderCard } from "../_components/providers/booking-provider-card";

export default function BookingProvidersPage() {
  usePageTitle("Providers · Booking");
  const status = useBookingStatus();
  const calendly = useQuery(api.calendly.oauthQueries.getConnectionStatus, {});
  const search = useSearchParams();
  if (!status) return <BookingPageSkeleton />;
  return (
    <BookingProviderCard
      status={status}
      calendlyStatus={calendly}
      provider={providerFromParam(search.get("provider"))}
      onBrowse={(provider) => {
        if (window.location.pathname === sectionHref("providers")) {
          window.history.replaceState(null, "", sectionHref("providers", provider));
        }
      }}
    />
  );
}
