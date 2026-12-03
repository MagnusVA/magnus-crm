import type { ReactNode } from "react";
import Link from "next/link";
import { PageBand } from "@/app/workspace/_components/page-band";
import { Button } from "@/components/ui/button";

const TABS = [
  { href: "/workspace/settings/fathom", label: "Closers" },
  { href: "/workspace/settings/fathom/checks", label: "Automatic checks" },
];

/** Fathom's band, on both of its pages: what the page is for, the way to the recordings that wait, and the tabs. */
export function FathomPageBand({
  current,
  description,
  figures,
}: {
  current: (typeof TABS)[number]["label"];
  description: ReactNode;
  figures?: ReactNode;
}) {
  return (
    <PageBand
      title="Fathom"
      description={description}
      back={{ href: "/workspace/settings?tab=integrations", label: "Settings" }}
      actions={
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          {figures}
          <Button asChild className="font-semibold">
            <Link href="/workspace/operations/recordings">Check recordings</Link>
          </Button>
        </div>
      }
    >
      <nav
        aria-label="Fathom"
        className="-mx-4 flex gap-[22px] overflow-x-auto border-t border-board-line px-4 [scrollbar-width:none] @lg:-mx-[18px] @lg:px-[18px]"
      >
        {TABS.map((tab) => (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={tab.label === current ? "page" : undefined}
            className="flex h-10 shrink-0 items-center border-b-2 border-transparent font-condensed text-[13px] font-semibold tracking-[0.12em] whitespace-nowrap text-board-muted uppercase outline-none hover:text-board-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:border-primary aria-[current=page]:text-board-foreground"
          >
            {tab.label}
          </Link>
        ))}
      </nav>
    </PageBand>
  );
}

export const CLOSERS_LINE = "Each closer connects their own Fathom from Profile.";
export const CHECKS_LINE = "What Magnus works out from the recordings by itself, and what it costs.";
