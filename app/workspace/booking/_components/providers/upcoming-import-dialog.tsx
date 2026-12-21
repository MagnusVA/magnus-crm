"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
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
type Group = "ready" | "imported" | "unconfirmed" | "review";

const BookingCheckDialog = dynamic(() => import("./booking-check-dialog"));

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
  const [tab, setTab] = useState<Group>("ready");
  const [results, setResults] = useState<Record<string, Outcome>>({});
  const [running, setRunning] = useState(false);
  const [stopped, setStopped] = useState("");
  const [ran, setRan] = useState(false);
  // The calls sent in this run, the one in flight, and the one that failed without an answer.
  const [batch, setBatch] = useState(0);
  const [current, setCurrent] = useState("");
  const [unconfirmed, setUnconfirmed] = useState("");
  // Each scan or run gets a ticket; work from an older ticket is dropped.
  const ticket = useRef(0);
  // The booking being compared opens on top; this dialog and its progress stay mounted.
  const [comparing, setComparing] = useState("");
  const compareTrigger = useRef<HTMLElement | null>(null);

  const check = useCallback(async () => {
    const mine = ++ticket.current;
    setScan({ state: "loading" });
    setTab("ready");
    setResults({});
    setStopped("");
    setRan(false);
    setBatch(0);
    setCurrent("");
    setUnconfirmed("");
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
  // Groups follow each call's latest answer, so a run moves calls between tabs as it goes.
  const groupOf = (row: Row): Group => {
    const result = results[row.id];
    if (result) return result.imported ? "imported" : "review";
    if (row.id === unconfirmed) return "unconfirmed";
    return row.key && !row.issue ? "ready" : "review";
  };
  const groups: Record<Group, Row[]> = { ready: [], imported: [], unconfirmed: [], review: [] };
  for (const row of rows) groups[groupOf(row)].push(row);
  const ready = groups.ready;
  const imported = groups.imported.length;
  const declined = Object.values(results).filter((r) => !r.imported).length;
  const done = Object.keys(results).length;
  const tabs = ([
    ["ready", ran && !running ? "Not attempted" : "Ready to import", !ran || ready.length > 0],
    ["imported", "Imported", ran],
    ["unconfirmed", "Not confirmed", groups.unconfirmed.length > 0],
    ["review", "Needs review", true],
  ] as const).filter(([, , visible]) => visible);
  const active = tabs.some(([id]) => id === tab) ? tab : tabs[0][0];
  const shown = groups[active];

  const run = async () => {
    const mine = ticket.current;
    const queue = ready;
    let accepted = 0;
    let interrupted = false;
    setRunning(true);
    setRan(true);
    setBatch(queue.length);
    for (const row of queue) {
      if (ticket.current !== mine) break;
      setCurrent(row.id);
      try {
        const result = await applyOne({ id: row.id, key: row.key! });
        if (result.imported) accepted += 1;
        if (ticket.current === mine) setResults((prev) => ({ ...prev, [row.id]: result }));
      } catch (error) {
        if (ticket.current === mine) {
          // No answer came back, so this call may or may not be in Magnus.
          setUnconfirmed(row.id);
          setStopped(getErrorMessage(error, "Magnus couldn’t confirm the import."));
        }
        interrupted = true;
        break;
      }
    }
    if (ticket.current !== mine) return;
    setCurrent("");
    setRunning(false);
    setTab(interrupted ? "unconfirmed" : accepted === queue.length ? "imported" : "review");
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
              <div role="group" aria-label="Upcoming calls" className="flex flex-wrap gap-1 border-b">
                {tabs.map(([id, title]) => (
                  <button key={id} type="button" aria-pressed={active === id} onClick={() => setTab(id)}
                    className="-mb-px flex items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-[13px] font-semibold text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset aria-pressed:border-primary aria-pressed:text-foreground">
                    <TranslatableText>{title}</TranslatableText>
                    <span className="rounded bg-foreground/7 px-1.5 text-xs leading-5 tabular-nums">
                      <TranslatableText>{String(groups[id].length)}</TranslatableText>
                    </span>
                  </button>
                ))}
              </div>
              {active === "unconfirmed" && shown.length ? (
                <p className="text-[13px] text-warning-ink">
                  Verify this appointment in Magnus before retrying. Use the booking ID below to compare it with Calvana.
                  Check again only refreshes the list of eligible calls.
                </p>
              ) : null}
              {!shown.length ? (
                <p role="status" className="py-4 text-muted-foreground">
                  <TranslatableText>
                    {active === "ready"
                      ? "No calls are ready. See Needs review for what to check."
                      : active === "imported"
                        ? running ? "No calls are imported yet." : "No calls were imported. See Needs review for what to check."
                        : ran ? "No calls need review." : "Every call here can be imported."}
                  </TranslatableText>
                </p>
              ) : (
                <ul className="divide-y">
                  {shown.map((row) => {
                    const result = results[row.id];
                    const group = groupOf(row);
                    const status = result
                      ? result.imported ? "Imported" : "Not imported"
                      : row.id === current && running ? "Importing…"
                        : group === "unconfirmed" ? "Not confirmed"
                          : ran && !running && group === "ready" ? "Not attempted" : "";
                    const issue = result && !result.imported
                      ? result.issue ?? row.issue ?? "Magnus didn’t import this call. Check again before retrying."
                      : row.issue;
                    return (
                      <li key={row.id} className="grid min-w-0 gap-0.5 py-2.5 wrap-anywhere">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                          <span className="font-medium">{when(row.start, zone)}</span>
                          {status ? (
                            <span className={cn("text-[13px] font-medium",
                              result?.imported || status === "Importing…" ? "text-foreground"
                                : status === "Not attempted" ? "text-muted-foreground" : "text-warning-ink")}>
                              <TranslatableText>{status}</TranslatableText>
                            </span>
                          ) : null}
                        </div>
                        <p className="text-[13px]">
                          Host · {row.host} → Closer · {row.closer ?? <span className="text-warning-ink">No closer mapped</span>}
                          <span className="text-muted-foreground"> · {row.calendar} · {row.program ?? "Program unavailable"}</span>
                        </p>
                        {issue ? <p className="text-[13px] text-warning-ink">{issue}</p> : null}
                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                          <p className="text-xs text-muted-foreground">
                            {row.source === "event" ? "Original booking" : "Current copy"} · <span className="font-mono">{row.id}</span>
                          </p>
                          {group !== "ready" && (
                            <Button size="sm" variant="outline" disabled={running} aria-label={`Compare booking ${row.id}`}
                              onClick={(event) => {
                                compareTrigger.current = event.currentTarget;
                                setComparing(row.id);
                              }}>
                              Compare
                            </Button>
                          )}
                        </div>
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
                <TranslatableText>
                  {running
                    ? `Importing ${Math.min(done + 1, batch)} of ${batch}…`
                    : [
                      `${imported} imported`,
                      `${declined} moved to Needs review`,
                      groups.unconfirmed.length ? `${groups.unconfirmed.length} not confirmed` : "",
                      ready.length ? `${ready.length} not attempted` : "",
                    ].filter(Boolean).join(" · ")}
                </TranslatableText>
              </p>
              {stopped && (
                <p role="alert" className="wrap-anywhere text-warning-ink">
                  {stopped} Check the call under Not confirmed.
                </p>
              )}
            </div>
          ) : null}
          <Button variant="outline" disabled={running} onClick={close}>Close</Button>
          {ran || scan.state !== "ready" || !ready.length ? (
            scan.state !== "loading" && <Button variant="outline" disabled={running} onClick={() => void check()}>Check again</Button>
          ) : (
            <Button disabled={!ready.length || active !== "ready"} onClick={() => void run()}>
              <TranslatableText>{`Import ${ready.length} ${ready.length === 1 ? "call" : "calls"}`}</TranslatableText>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
      {comparing && <BookingCheckDialog key={comparing} id={comparing} zone={zone} trigger={compareTrigger}
        close={() => setComparing("")} />}
    </Dialog>
  );
}
