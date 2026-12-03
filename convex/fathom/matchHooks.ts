import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { onRecordingMatchedForInsights } from "../callInsights/trigger";
import { queueSecondOpinion } from "../secondOpinion/trigger";

/** Every recording that gains readable content for a meeting queues the readers that wait for one. */
export async function onRecordingMatched(
  ctx: MutationCtx,
  args: { meetingId: Id<"meetings">; recordingId: Id<"callRecordings"> },
): Promise<void> {
  await queueSecondOpinion(ctx, { meetingId: args.meetingId, trigger: "recording_matched" });
  // Call insights reads the call too. Gated and non-throwing: with the
  // feature off this is two reads and nothing else.
  await onRecordingMatchedForInsights(ctx, { recordingId: args.recordingId });
}
