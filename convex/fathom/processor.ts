import { v } from "convex/values";
import { internalMutation } from "../_generated/server";

/**
 * The team-key intake, kept as a stub through the switch to per-closer
 * connections. A team webhook or reconciliation action that was already
 * running at deploy calls it with its old arguments, gets `false` and
 * deletes the payload file it stored. It writes nothing. The cleanup PR
 * deletes it.
 */
export const ingest = internalMutation({
  args: {
    connectionId: v.id("tenantFathomConnections"),
    webhookMessageId: v.string(),
    payloadStorageId: v.optional(v.id("_storage")),
    payload: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async () => false,
});
