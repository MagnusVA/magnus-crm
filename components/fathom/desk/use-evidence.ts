"use client";

import { useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { getErrorMessage } from "@/lib/errors";
import type { DeskEvidence, DeskRow } from "@/lib/fathom-desk";

type Loaded = { data: DeskEvidence; error?: undefined } | { data?: undefined; error: string };

/** A recording as the queue last showed it: new evidence when its calls or its group change. */
const keyOf = (row: DeskRow) => `${row.recordingId}:${row.partsRevision}:${row.group}`;

/**
 * Who spoke on the open recording, and on the next one before it is opened,
 * so moving on doesn't wait. Held in memory for those two only.
 */
export function useEvidence(current: DeskRow | null, next: DeskRow | null) {
  const load = useAction(api.fathom.desk.evidence);
  const [loaded, setLoaded] = useState<Readonly<Record<string, Loaded>>>({});
  // The newest request for each recording: an older one that ends later is ignored.
  const started = useRef(new Map<string, symbol>());
  const currentKey = current ? keyOf(current) : null;
  const nextKey = next ? keyOf(next) : null;
  const currentId = current?.recordingId;
  const nextId = next?.recordingId;
  const [attempt, setAttempt] = useState(0);
  // Left behind: its names don't stay in memory, and it is read again when reopened.
  const kept = Object.entries(loaded).filter(([key]) => key === currentKey || key === nextKey);
  if (kept.length < Object.keys(loaded).length) setLoaded(Object.fromEntries(kept));

  useEffect(() => {
    const wanted = [
      { key: currentKey, recordingId: currentId },
      { key: nextKey, recordingId: nextId },
    ];
    const keep = new Set(wanted.map((item) => item.key));
    for (const key of started.current.keys()) if (!keep.has(key)) started.current.delete(key);
    for (const { key, recordingId } of wanted) {
      if (!key || !recordingId || started.current.has(key)) continue;
      const request = Symbol(key);
      started.current.set(key, request);
      const settle = (result: Loaded) => {
        if (started.current.get(key) === request) setLoaded((all) => ({ ...all, [key]: result }));
      };
      load({ recordingId }).then(
        (data) => settle({ data }),
        (error: unknown) => settle({ error: getErrorMessage(error, "Couldn't load who spoke.") }),
      );
    }
  }, [load, currentKey, currentId, nextKey, nextId, attempt]);

  return {
    evidence: currentKey ? loaded[currentKey]?.data : undefined,
    error: currentKey ? loaded[currentKey]?.error : undefined,
    reload: () => {
      if (!currentKey) return;
      started.current.delete(currentKey);
      setLoaded((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== currentKey)));
      setAttempt((n) => n + 1);
    },
  };
}
