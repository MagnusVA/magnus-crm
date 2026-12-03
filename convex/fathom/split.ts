import { v } from "convex/values";
import { internalAction } from "../_generated/server";

/** Filled in by the split job; declared so `requestSplit` can schedule it. */
export const run = internalAction({
  args: { jobId: v.id("fathomSplitJobs") },
  returns: v.null(),
  handler: async () => null,
});
