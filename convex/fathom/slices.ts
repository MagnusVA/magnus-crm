import type { Doc } from "../_generated/dataModel";

/**
 * Reading a recording's state, with no other imports: the AI readers check
 * these before they queue, and `parts.ts` (which calls those readers) writes
 * the state.
 */
export const isPart = (row: Doc<"callRecordings">) => row.sourceRecordingId !== undefined;
/** A part that has its verified lines. */
export const partReady = (row: Doc<"callRecordings">) =>
  row.sourceRecordingId !== undefined && row.slice !== undefined && row.transcriptStorageId !== undefined;

export const splitMode = (tenant: Doc<"tenants"> | null) => tenant?.fathomSplit?.mode ?? "manual";
export const splitEpoch = (tenant: Doc<"tenants"> | null) => tenant?.fathomSplit?.epoch ?? 0;

/** True when a part's lines may be read now: a person verified it, or the models did and that is switched on. */
export function sliceServed(part: Doc<"callRecordings">, tenant: Doc<"tenants"> | null): boolean {
  if (!partReady(part) || !part.slice) return false;
  return (
    part.slice.verifiedBy === "manual" ||
    (splitMode(tenant) === "auto" && part.slice.epoch === splitEpoch(tenant))
  );
}
