"use client";

import { useAction } from "convex/react";
import { ConvexError } from "convex/values";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/convex/_generated/api";
import type { CalvanaAnalyticsInput, CalvanaAnalyticsResult } from "@/convex/calvana/analyticsContract";

export type CalvanaPanel = CalvanaAnalyticsInput["panel"];
export type CalvanaSelection<P extends CalvanaPanel> = Extract<CalvanaAnalyticsInput, { panel: P }>;
export type CalvanaResult<P extends CalvanaPanel> = Extract<CalvanaAnalyticsResult, { panel: P }>;

const FALLBACK = "Calvana didn't answer this report. Try again in a moment.";

/** The backend's own words for an expected failure, or a plain fallback. Never the raw error. */
export function calvanaErrorMessage(error: unknown) {
  if (error instanceof ConvexError) {
    const data: unknown = error.data;
    if (typeof data === "string" && data.length > 0) return data;
    if (typeof data === "object" && data !== null && "message" in data && typeof data.message === "string") {
      return data.message;
    }
  }
  return FALLBACK;
}

function isPanel<P extends CalvanaPanel>(
  result: CalvanaAnalyticsResult,
  panel: P,
): result is CalvanaResult<P> {
  return result.panel === panel;
}

/** One Calvana analytics read of a JSON selection, checked against the panel it asked for. */
export function useCalvanaReader() {
  const read = useAction(api.calvana.analytics.read);
  return useCallback(
    async <P extends CalvanaPanel>(panel: P, input: string): Promise<CalvanaResult<P>> => {
      const result = await read({ input });
      if (!isPanel(result, panel)) throw new Error("Calvana answered another report.");
      return result;
    },
    [read],
  );
}

type Entry<R> = { data?: R; fetchedAt?: number; error?: string; loading: boolean };

/**
 * A Calvana panel read, cached per selection for the page's life. It reads
 * only while `active` (the visible panel), once per selection, and again only
 * on `refresh`. A late answer lands under its own selection, so it never
 * replaces what another selection shows, and a refresh's answer wins over an
 * earlier request still in flight. While a new selection loads, the last
 * answer stays on screen dimmed.
 */
export function useCalvanaRead<P extends CalvanaPanel>(
  panel: P,
  selection: CalvanaSelection<P> | null,
  active: boolean,
) {
  const run = useCalvanaReader();
  const key = selection ? JSON.stringify(selection) : null;
  const [entries, setEntries] = useState<Record<string, Entry<CalvanaResult<P>>>>({});
  const [last, setLast] = useState<CalvanaResult<P> | undefined>();
  const [tick, setTick] = useState(0);
  const started = useRef(new Set<string>());
  const latest = useRef(new Map<string, number>());

  useEffect(() => {
    if (!active || key === null || started.current.has(key)) return;
    started.current.add(key);
    const id = (latest.current.get(key) ?? 0) + 1;
    latest.current.set(key, id);
    const update = (next: (entry: Entry<CalvanaResult<P>> | undefined) => Entry<CalvanaResult<P>>) =>
      setEntries((current) => ({ ...current, [key]: next(current[key]) }));
    Promise.resolve()
      .then(() => {
        update((entry) => ({ ...entry, loading: true, error: undefined }));
        return run(panel, key);
      })
      .then((data) => {
        if (latest.current.get(key) !== id) return;
        update(() => ({ data, fetchedAt: Date.now(), loading: false }));
        setLast(data);
      })
      .catch((error: unknown) => {
        if (latest.current.get(key) !== id) return;
        // A failed read can be retried.
        started.current.delete(key);
        update((entry) => ({ ...entry, loading: false, error: calvanaErrorMessage(error) }));
      });
  }, [active, key, panel, run, tick]);

  const refresh = useCallback(() => {
    if (key === null) return;
    started.current.delete(key);
    setTick((value) => value + 1);
  }, [key]);

  const entry = key === null ? undefined : entries[key];
  const fresh = entry?.data;
  const waiting = key !== null && (entry === undefined || entry.loading);
  return {
    /** This selection's answer, or the last answer while this one loads. */
    data: fresh ?? (waiting ? last : undefined),
    /** Showing an older answer while this selection loads. */
    reloading: fresh === undefined ? waiting && last !== undefined : Boolean(entry?.loading),
    loading: waiting,
    error: entry?.loading ? undefined : entry?.error,
    fetchedAt: entry?.fetchedAt,
    refresh,
  };
}
