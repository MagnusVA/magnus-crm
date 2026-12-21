import { ConvexError, v } from "convex/values";
import { requireIdentity } from "../requireIdentity";
import { internal } from "../_generated/api";
import { action } from "../_generated/server";
import {
  calvanaAnalyticsRequest,
  parseCalvanaAnalyticsResult,
  type CalvanaAnalyticsResult,
} from "./analyticsContract";
import { providerError, request } from "./api";

export const read = action({
  args: { input: v.string() },
  handler: async (ctx, { input }): Promise<CalvanaAnalyticsResult> => {
    await requireIdentity(ctx);
    const conn = await ctx.runQuery(internal.calvana.settings.reporting);
    if (!conn) throw new ConvexError("Enable workspace analytics in Booking → Providers → Calvana first.");
    let selection;
    try {
      if (input.length > 16_384) throw new Error();
      selection = calvanaAnalyticsRequest(JSON.parse(input));
    } catch {
      throw new ConvexError("Choose a valid Calvana date range and filters.");
    }
    try {
      const result = await request(ctx, conn, selection.path, { query: selection.query });
      const current = await ctx.runQuery(internal.calvana.settings.reporting);
      if (!current || current.generation !== conn.generation || current.workspaceId !== conn.workspaceId) {
        throw new ConvexError("Report access changed. Refresh before continuing.");
      }
      return parseCalvanaAnalyticsResult(selection.selection, result);
    } catch (error) {
      throw providerError(error);
    }
  },
});
