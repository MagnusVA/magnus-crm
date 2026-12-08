"use client";

import { useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

/** Who spoke on a row, for its name. Held in memory only, for this visit. */
export type RowLabel = { transcript: boolean; guests: string[]; more: number };

/** One call reads at most this many rows: the server reads no more. */
const BATCH = 12;

/**
 * Reads who spoke on the rows in view, a batch at a time, and remembers it
 * while the page is open. A row that fails is asked again when it comes back
 * into view.
 */
export function useRowLabels(visible: readonly string[]) {
  const load = useAction(api.fathom.desk.labels);
  const [labels, setLabels] = useState<ReadonlyMap<string, RowLabel>>(new Map());
  const asked = useRef(new Set<string>());
  const wantedKey = visible.join(",");

  useEffect(() => {
    const wanted = wantedKey ? wantedKey.split(",") : [];
    const missing = wanted.filter((id) => !asked.current.has(id));
    for (let at = 0; at < missing.length; at += BATCH) {
      const batch = missing.slice(at, at + BATCH);
      for (const id of batch) asked.current.add(id);
      load({ recordingIds: batch as Id<"callRecordings">[] }).then(
        (result) =>
          setLabels((all) => {
            const next = new Map(all);
            for (const item of result) next.set(item.recordingId, item);
            return next;
          }),
        () => {
          for (const id of batch) asked.current.delete(id);
        },
      );
    }
  }, [load, wantedKey]);

  return labels;
}
