"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";

type Row = FunctionReturnType<typeof api.calvana.upcoming.preview>["rows"][number];
type Scan =
  | { state: "loading" }
  | { state: "failed"; error: string }
  | { state: "ready"; cutover: number; rows: Row[] };
type Outcome = { imported: boolean; issue?: string };

// About 1,000 calls at 20 per page. A longer list stops rather than showing part of it.
const MAX_PAGES = 50;

function when(at: number, zone: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "medium", timeStyle: "short" }).format(at);
}

// Mounted while open. The preview and results live only in this instance.
export default function UpcomingImportDialog({ zone, close, trigger }: {
  zone: string;
  close: () => void;
  trigger: React.RefObject<HTMLButtonElement | null>;
}) {
  const preview = useAction(api.calvana.upcoming.preview);
  const applyOne = useAction(api.calvana.upcoming.applyOne);
  const [scan, setScan] = useState<Scan>({ state: "loading" });
  const [tab, setTab] = useState<"ready" | "review">("ready");
  const [results, setResults] = useState<Record<string, Outcome>>({});
  const [running, setRunning] = useState(false);
  const [stopped, setStopped] = useState("");
  const [ran, setRan] = useState(false);
  // Each scan or run gets a ticket; work from an older ticket is dropped.
  const ticket = useRef(0);

  const check = useCallback(async () => {
    const mine = ++ticket.current;
    setScan({ state: "loading" });
    setTab("ready");
    setResults({});
    setStopped("");
    setRan(false);
    try {
      const rows = new Map<string, Row>();
      let page = await preview({});
      const { after, cutover } = page;
      for (let n = 1; ; n++) {
        if (ticket.current !== mine) return;
        if (page.cutover !== cutover) throw new Error("The Calvana setup changed. Check again.");
        for (const row of page.rows) rows.set(row.id, row);
        if (!page.cursor) break;
        if (n >= MAX_PAGES) throw new Error("Calvana listed more upcoming calls than Magnus can check at once. Nothing was imported.");
        page = await preview({ after, cursor: page.cursor });
      }
      if (rows.size && ![...rows.values()].some((row) => row.key && !row.issue)) setTab("review");
      setScan({ state: "ready", cutover, rows: [...rows.values()].sort((a, b) => a.start - b.start) });
    } catch (error) {
      if (ticket.current === mine) setScan({ state: "failed", error: getErrorMessage(error, "Couldn’t check Calvana. Nothing was imported.") });
    }
  }, [preview]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) return check(); });
    return () => { active = false; ticket.current += 1; };
  }, [check]);

  const rows = scan.state === "ready" ? scan.rows : [];
  const ready = rows.filter((row) => row.key && !row.issue);
  const review = rows.filter((row) => !row.key || row.issue);
  const shown = tab === "ready" ? ready : review;
  const imported = Object.values(results).filter((r) => r.imported).length;
  const done = Object.keys(results).length;

  const run = async () => {
    const mine = ticket.current;
    setRunning(true);
    setRan(true);
    for (const row of ready) {
      if (ticket.current !== mine) break;
      try {
        const result = await applyOne({ id: row.id, key: row.key! });
        if (ticket.current === mine) setResults((prev) => ({ ...prev, [row.id]: result }));
      } catch (error) {
        if (ticket.current === mine) setStopped(getErrorMessage(error, "Calvana stopped responding."));
        break;
      }
    }
    setRunning(false);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !running) close(); }}>
      <DialogContent
        showCloseButton={!running}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}
        className="ph-no-capture max-h-[90dvh] max-w-[calc(100%-1rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-3xl"
      >
        <DialogHeader className="pr-5">
          <DialogTitle>Import upcoming Calvana calls</DialogTitle>
          <DialogDescription>
            {scan.state === "ready" ? `Calls booked before Calvana went live on ${when(scan.cutover, zone)}` : "Calls booked before Calvana went live"} · Times in {zone}
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 content-start gap-3 overflow-y-auto pr-1 text-sm wrap-anywhere">
          <div className="rounded-lg bg-muted/60 p-3 text-[13px] leading-5">
            <p>
              Magnus will add each missing call at its scheduled time using the closer and program shown below.
              Direct calls have no assigned program until the call or sale. No invitations are sent.
            </p>
            <p className="mt-1 text-muted-foreground">
              Only original bookings can earn acquisition credit. A copy from the current schedule earns none.
              Calls under Needs review are excluded from this import.
            </p>
          </div>

          {scan.state === "loading" ? (
            <p role="status" className="flex items-center gap-2 py-6"><Spinner /> Checking upcoming calls in Calvana…</p>
          ) : scan.state === "failed" ? (
            <p role="alert" className="py-4">{scan.error}</p>
          ) : !rows.length ? (
            <p role="status" className="py-6 text-muted-foreground">No upcoming calls from before the switch are waiting. Nothing to import.</p>
          ) : (
            <>
              <div role="group" aria-label="Upcoming calls" className="flex gap-1 border-b">
                {([["ready", "Ready to import", ready.length], ["review", "Needs review", review.length]] as const).map(([id, title, count]) => (
                  <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}
                    className="-mb-px flex items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-[13px] font-semibold text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset aria-pressed:border-primary aria-pressed:text-foreground">
                    {title}
                    <span className="rounded bg-foreground/7 px-1.5 text-xs leading-5 tabular-nums">{count}</span>
                  </button>
                ))}
              </div>
              {!shown.length ? (
                <p role="status" className="py-4 text-muted-foreground">
                  {tab === "ready" ? "No calls are ready. See Needs review for what to check." : "Every call here can be imported."}
                </p>
              ) : (
                <ul className="divide-y">
                  {shown.map((row) => {
                    const result = results[row.id];
                    return (
                      <li key={row.id} className="grid gap-0.5 py-2.5">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                          <span className="font-medium">{when(row.start, zone)}</span>
                          {result ? (
                            <span className={cn("text-[13px] font-medium", result.imported ? "text-foreground" : "text-warning-ink")}>
                              {result.imported ? "Imported" : "Not imported"}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-[13px]">
                          Host · {row.host} → Closer · {row.closer ?? <span className="text-warning-ink">No closer mapped</span>}
                          <span className="text-muted-foreground"> · {row.calendar} · {row.program ?? "Program unavailable"}</span>
                        </p>
                        {row.issue || result?.issue ? <p className="text-[13px] text-warning-ink">{result?.issue ?? row.issue}</p> : null}
                        <p className="text-xs text-muted-foreground">
                          {row.source === "event" ? "Original booking" : "Current copy"} · <span className="font-mono">{row.id}</span>
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>

        <DialogFooter className="items-center">
          {running || ran ? (
            <div className="mr-auto grid gap-1 text-[13px] text-muted-foreground">
              <p role="status" className="flex items-center gap-2">
                {running ? <Spinner /> : null}
                <TranslatableText>{running ? `Importing ${Math.min(done + 1, ready.length)} of ${ready.length}…` : `${imported} imported · ${done - imported} not imported`}</TranslatableText>
              </p>
              {stopped && (
                <p role="alert" className="wrap-anywhere text-warning-ink">
                  {stopped} Check again to verify the remaining {ready.length - done} {ready.length - done === 1 ? "call" : "calls"}.
                </p>
              )}
            </div>
          ) : null}
          <Button variant="outline" disabled={running} onClick={close}>Close</Button>
          {ran || scan.state !== "ready" ? (
            scan.state !== "loading" && <Button variant="outline" disabled={running} onClick={() => void check()}>Check again</Button>
          ) : (
            <Button disabled={!ready.length || tab !== "ready"} onClick={() => void run()}>
              <TranslatableText>{`Import ${ready.length} ${ready.length === 1 ? "call" : "calls"}`}</TranslatableText>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
