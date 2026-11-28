import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { log } from "../lib/observability/log";
import { timeoutSignal } from "../lib/timeoutSignal";
import { FATHOM_BASE } from "./client";

/**
 * Turns the team API key off after the switch to per-closer connections.
 * Run by hand right after the deploy, against production (`--prod`; without
 * it the CLI uses the deployment in .env.local):
 *
 *   npx convex run --prod fathom/legacyShutdown:run
 *   npx convex run --prod fathom/legacyShutdown:status
 *
 * Each run makes one attempt per team-key row: it deletes the row's webhook
 * in Fathom with the key, then erases the key and the webhook secret. If
 * Fathom refuses (401 or 403), the owner deletes that webhook in Fathom's API
 * settings and runs it again with `{"eraseKeyFor": "<connectionId>"}`, which
 * erases that one row's key without calling Fathom. Magnus's old route
 * already answers 404. Afterwards, revoke the team key in Fathom too: a
 * queued retry of an old webhook deletion can still hold a copy. Logs carry
 * ids and status codes only. The cleanup PR deletes this file.
 */

const keyRow = v.object({
  connectionId: v.id("tenantFathomConnections"),
  tenantId: v.id("tenants"),
  apiKey: v.string(),
  webhookId: v.optional(v.string()),
});
type KeyRow = typeof keyRow.type;

export const rowsWithKeys = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    rows: v.array(keyRow),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, a) => {
    const page = await ctx.db
      .query("tenantFathomConnections")
      .paginate({ cursor: a.cursor, numItems: 50 });
    return {
      rows: page.page.map((row) => ({
        connectionId: row._id,
        tenantId: row.tenantId,
        apiKey: row.apiKey,
        ...(row.webhookId ? { webhookId: row.webhookId } : {}),
      })),
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

/** Erases the key and the webhook secret. The fields stay required until the cleanup PR. */
export const erase = internalMutation({
  args: { connectionId: v.id("tenantFathomConnections") },
  returns: v.null(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get("tenantFathomConnections", a.connectionId);
    if (!row) return null;
    await ctx.db.patch("tenantFathomConnections", row._id, {
      apiKey: "",
      keyLast4: "",
      webhookId: undefined,
      webhookSecret: undefined,
      connectionStatus: "disconnected",
      operationToken: undefined,
      operationUntil: undefined,
      reconcileToken: undefined,
      reconcileUntil: undefined,
      healthWarnings: undefined,
      lastError: "Team key erased after the switch to per-closer connections.",
    });
    return null;
  },
});

export const record = internalMutation({
  args: { connectionId: v.id("tenantFathomConnections"), note: v.string() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get("tenantFathomConnections", a.connectionId);
    if (row) await ctx.db.patch("tenantFathomConnections", row._id, { lastError: a.note });
    return null;
  },
});

const outcome = v.union(
  v.literal("already_erased"),
  v.literal("erased"),
  v.literal("webhook_deleted"),
  v.literal("delete_in_fathom"),
  v.literal("run_again"),
);

export const run = internalAction({
  // Erases this one row's key without calling Fathom, after the owner
  // deleted its webhook in Fathom by hand.
  args: { eraseKeyFor: v.optional(v.id("tenantFathomConnections")) },
  returns: v.array(v.object({ connectionId: v.id("tenantFathomConnections"), outcome })),
  handler: async (ctx, a) => {
    const rows: KeyRow[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page: { rows: KeyRow[]; continueCursor: string; isDone: boolean } =
        await ctx.runQuery(internal.fathom.legacyShutdown.rowsWithKeys, { cursor });
      rows.push(...page.rows);
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    const results: { connectionId: Id<"tenantFathomConnections">; outcome: typeof outcome.type }[] =
      [];
    for (const row of rows) {
      const connectionId = row.connectionId;
      if (!row.apiKey) {
        results.push({ connectionId, outcome: "already_erased" });
        continue;
      }
      if (a.eraseKeyFor === connectionId || !row.webhookId) {
        await ctx.runMutation(internal.fathom.legacyShutdown.erase, { connectionId });
        results.push({ connectionId, outcome: "erased" });
        continue;
      }
      let status: number | undefined;
      try {
        // https://developers.fathom.ai/api-reference/webhooks/delete-a-webhook
        const response = await fetch(
          `${FATHOM_BASE}/webhooks/${encodeURIComponent(row.webhookId)}`,
          {
            method: "DELETE",
            headers: { "X-Api-Key": row.apiKey },
            signal: timeoutSignal(20_000),
          },
        );
        status = response.status;
        await response.body?.cancel();
      } catch {
        status = undefined;
      }
      log.info("fathom.legacy_shutdown.delete", { connectionId, tenantId: row.tenantId, status });
      if (status !== undefined && ((status >= 200 && status < 300) || status === 404)) {
        await ctx.runMutation(internal.fathom.legacyShutdown.erase, { connectionId });
        results.push({ connectionId, outcome: "webhook_deleted" });
      } else if (status === 401 || status === 403) {
        await ctx.runMutation(internal.fathom.legacyShutdown.record, {
          connectionId,
          note: `Fathom refused to delete webhook ${row.webhookId} (HTTP ${status}). Delete it in Fathom's API settings, then run legacyShutdown:run with {"eraseKeyFor": "${connectionId}"}.`,
        });
        results.push({ connectionId, outcome: "delete_in_fathom" });
      } else {
        await ctx.runMutation(internal.fathom.legacyShutdown.record, {
          connectionId,
          note: `Deleting webhook ${row.webhookId} failed (${status ? `HTTP ${status}` : "no response"}). Run legacyShutdown:run again.`,
        });
        results.push({ connectionId, outcome: "run_again" });
      }
    }
    return results;
  },
});

/** Whether every team key is erased, and what each run recorded. No secrets. */
export const status = internalQuery({
  args: {},
  returns: v.object({
    done: v.boolean(),
    rows: v.array(
      v.object({
        connectionId: v.id("tenantFathomConnections"),
        tenantId: v.id("tenants"),
        connectionStatus: v.string(),
        keyErased: v.boolean(),
        webhookId: v.optional(v.string()),
        note: v.optional(v.string()),
      }),
    ),
  }),
  handler: async (ctx) => {
    // One row per tenant that ever connected the team key: a short table.
    // Every row that still holds a key is listed; erased ones up to 50 rows.
    let done = true;
    const rows = [];
    for await (const row of ctx.db.query("tenantFathomConnections")) {
      const keyErased = row.apiKey === "";
      done &&= keyErased;
      if (keyErased && rows.length >= 50) continue;
      rows.push({
        connectionId: row._id,
        tenantId: row.tenantId,
        connectionStatus: row.connectionStatus,
        keyErased,
        ...(row.webhookId ? { webhookId: row.webhookId } : {}),
        ...(row.lastError ? { note: row.lastError } : {}),
      });
    }
    return { done, rows };
  },
});
