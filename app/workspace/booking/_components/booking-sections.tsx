"use client";

import { createContext, useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { BookingProvider } from "@/convex/calvana/schema";
import { bookingView, calendlyHref, sectionHref, sectionLabel, SECTIONS, type BookingSection } from "@/lib/booking-setup/navigation";
import { useNow } from "@/hooks/use-now";
import { cn } from "@/lib/utils";

type BookingView = {
  provider: BookingProvider;
  preview: boolean;
  canIssue: boolean;
  needsAttention: boolean;
};

export const BookingViewContext = createContext<BookingView>({
  provider: "calendly", preview: false, canIssue: false, needsAttention: false,
});
export const useBookingView = () => useContext(BookingViewContext);

// The shell and command palette sit above BookingViewContext. Keep their
// labels and destinations in sync without subscribing to the full catalog.
export function useBookingNavigation(isAdmin: boolean) {
  const booking = useQuery(api.calvana.settings.navigation, isAdmin ? {} : "skip");
  return bookingView(usePathname(), useSearchParams(), booking?.selected);
}

export function CalendlyLink({ href, ...props }: ComponentProps<typeof Link>) {
  const { preview } = useBookingView();
  return <Link {...props} href={typeof href === "string" ? calendlyHref(href, preview) : href} />;
}

// Keep the previous subscription while the next minute loads. A clock
// refresh must not unmount an open setup or appointment review.
export function useBookingStatus() {
  const minute = Math.floor(useNow() / 60_000);
  const [previous, setPrevious] = useState(minute);
  const current = useQuery(api.calvana.settings.status, { minute });
  const pending = useQuery(api.calvana.settings.status, minute === previous ? "skip" : { minute: previous });
  if (current && minute !== previous) setPrevious(minute);
  return current ?? pending;
}

export function BookingSections({ section, problems = 0, inbox = 0, moreInbox = false, children }: {
  section: BookingSection;
  problems?: number;
  inbox?: number;
  moreInbox?: boolean;
  children?: ReactNode;
}) {
  const { provider, preview, needsAttention } = useBookingView();
  const current = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const tab = current.current;
    const parent = tab?.parentElement;
    if (!tab || !parent) return;
    // Keep the selected section visible on small screens without moving
    // the document or stealing focus when the page changes.
    const bounds = tab.getBoundingClientRect();
    const viewport = parent.getBoundingClientRect();
    if (bounds.right > viewport.right || bounds.left < viewport.left) {
      parent.scrollLeft += bounds.left - viewport.left - 16;
    }
  }, [section, provider]);

  return (
    <nav
      aria-label="Booking setup sections"
      className="-mx-4 flex items-center gap-[22px] overflow-x-auto border-t border-board-line px-4 [scrollbar-width:none] @lg:-mx-[18px] @lg:px-[18px]"
    >
      {SECTIONS.map((key) => {
        const active = key === section;
        const count = key === "coverage" ? problems : key === "inbox" ? inbox : 0;
        return (
          <Link
            key={key}
            ref={active ? current : undefined}
            href={sectionHref(key, preview || key === "providers" ? provider : null)}
            aria-current={active ? "page" : undefined}
            className="flex h-10 shrink-0 items-center gap-1.5 border-b-2 border-transparent font-condensed text-[13px] font-semibold tracking-[0.1em] whitespace-nowrap text-board-muted uppercase outline-none hover:text-board-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:border-primary aria-[current=page]:text-board-foreground"
          >
            {sectionLabel(key, provider)}
            {count > 0 && (
              <span className={cn("rounded bg-board-foreground/8 px-1.5 py-0.5 text-xs tabular-nums", key === "coverage" ? "text-board-danger" : "text-warning")}>
                {key === "inbox" && moreInbox ? count + "+" : count}
              </span>
            )}
            {key === "providers" && needsAttention && (
              <span className="relative size-1.5 rounded-full bg-warning"><span className="sr-only">Needs attention</span></span>
            )}
          </Link>
        );
      })}
      {children}
    </nav>
  );
}
