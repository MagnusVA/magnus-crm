"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useQuery } from "convex/react";
import { PlusIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { CalvanaBookingDialog } from "@/components/calvana/booking-dialog";
import { CalvanaConnection } from "../../settings/_components/integrations/booking-provider-calvana";
import { BookingBand } from "./booking-band";
import { BookingPageSkeleton } from "./booking-page-skeleton";
import { ProgramFormDialog } from "./program-form-dialog";

export function BookingWorkspace({ children }: { children: React.ReactNode }) {
  const status = useQuery(api.calvana.settings.status, {});
  const pathname = usePathname();
  const search = useSearchParams();
  const [creating, setCreating] = useState(false);
  const portal = pathname.endsWith("/portal");
  if (!status) return <BookingPageSkeleton />;
  if (status.selected !== "calvana")
    return (
      <>
        <BookingBand />
        {children}
      </>
    );
  const calendlySetup = !portal && (search.get("setup") === "calendly" || pathname.endsWith("/event-types"));
  if (calendlySetup) {
    return (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-4 py-3 text-sm">
          <span>These settings apply to Calendly. New bookings still use Calvana.</span>
          <Link href="/workspace/booking" className="font-medium underline">
            Back to Calvana
          </Link>
        </div>
        <BookingBand />
        {children}
      </>
    );
  }
  return (
    <>
      <header className="rounded-xl bg-board px-5 pt-5 text-board-foreground">
        <div className="flex flex-wrap items-start justify-between gap-3 pb-4">
          <div>
            <h1 className="text-[26px] font-semibold tracking-tight">
              {portal ? "Link portal" : "Booking setup"}
            </h1>
            <p className="text-sm text-board-muted">
              {status.paused ? "New bookings paused" : "New bookings through Calvana"}
              {status.calvana && " · " + status.calvana.name}
            </p>
          </div>
          <div className="dark flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
              <PlusIcon aria-hidden />
              New program
            </Button>
            <CalvanaBookingDialog />
          </div>
        </div>
        <nav
          aria-label="Booking setup sections"
          className="flex flex-wrap items-center gap-x-6 border-t border-board-line text-sm"
        >
          <Link
            className="py-3 text-board-muted aria-[current=page]:text-board-foreground"
            aria-current={!portal ? "page" : undefined}
            href="/workspace/booking"
          >
            Forms and hosts
          </Link>
          <Link
            className="py-3 text-board-muted aria-[current=page]:text-board-foreground"
            aria-current={portal ? "page" : undefined}
            href="/workspace/booking/portal"
          >
            Link portal
          </Link>
          <Link className="py-3 text-board-muted" href="/workspace/settings?tab=booking&provider=calendly">
            Switch provider
          </Link>
          {status.calendly.connected ? (
            <Link className="ml-auto py-3 text-board-muted" href="/workspace/booking?setup=calendly">
              Calendly setup
            </Link>
          ) : null}
        </nav>
      </header>
      {portal ? children : <CalvanaConnection status={status} />}
      <ProgramFormDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
