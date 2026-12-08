import { getFunctionName } from "convex/server";
import { vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { MutationCtx } from "../convex/_generated/server";

type Runner = {
  mutation: (ref: typeof internal.migrations.run, args: { fn: string; reset?: boolean }) => Promise<unknown>;
  finishAllScheduledFunctions: (advance: () => void) => Promise<void>;
};

/**
 * Runs the `humanDecided` backfill and its check, which is what lets a test
 * switch a matching rule on or let the re-check write. Needs fake timers and
 * `migrationsTest.register(t)` from "@convex-dev/migrations/test" first.
 */
export async function passHumanMarkCheck(t: Runner) {
  for (const ref of [
    internal.migrations.backfillFathomHumanDecided,
    internal.migrations.assertFathomHumanDecided,
  ]) {
    await t.mutation(internal.migrations.run, { fn: getFunctionName(ref), reset: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  }
}

/** A stored recording nobody has matched, with only the fields the table requires. */
export function insertRecording(
  ctx: MutationCtx,
  a: {
    tenantId: Id<"tenants">;
    userId: Id<"users">;
    fathomRecordingId: number;
    at: number;
    minutes?: number;
  },
) {
  return ctx.db.insert("callRecordings", {
    tenantId: a.tenantId,
    recordedByUserId: a.userId,
    recordedByEmail: "closer@example.com",
    fathomRecordingId: a.fathomRecordingId,
    url: `https://fathom.video/calls/${a.fathomRecordingId}`,
    shareUrl: `https://fathom.video/share/${a.fathomRecordingId}`,
    title: "Sales call",
    recordingStartAt: a.at,
    recordingEndAt: a.at + (a.minutes ?? 30) * 60_000,
    inviteeEmails: [],
    matchStatus: "unmatched",
    createdAt: a.at,
  });
}
