import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { env, internalMutation, type ActionCtx } from "../_generated/server";
import { openSecret, sealSecret } from "../lib/secretBox";
import { getCalvana } from "../lib/bookingProvider";
import { log } from "../lib/observability/log";
import { CalvanaError, calvanaRequest } from "./client";

type Scope = { tenantId: Id<"tenants">; workspaceId: string };
export function tokenKey() {
  if (!env.CALVANA_TOKEN_KEY) throw new ConvexError("Set CALVANA_TOKEN_KEY in Convex before connecting.");
  return env.CALVANA_TOKEN_KEY;
}
function label(scope: Scope, field: string) {
  return "calvana:" + scope.tenantId + ":" + scope.workspaceId + ":" + field;
}
export const seal = (scope: Scope, field: string, value: string) =>
  sealSecret(tokenKey(), value, label(scope, field));
export const open = (scope: Scope, field: string, value: string) =>
  openSecret(tokenKey(), value, label(scope, field));

const bucket = v.union(
  v.literal("read"),
  v.literal("write"),
  v.literal("analytics"),
  v.literal("availability"),
  v.literal("book"),
);
type Bucket = typeof bucket.type;
const minute = 60_000;
// One credential per workspace. Reserve across all tabs and background jobs.
// Stay below the shared rate to leave room for an in-flight request or retry.
function limits(forRequest: Bucket): [string, number, number][] {
  const read = forRequest !== "write" && forRequest !== "book";
  const list: [string, number, number][] = read
    ? [
        ["read", 300, minute],
        ["read/hour", 30000, 60 * minute],
      ]
    : [
        ["write", 60, minute],
        ["write/hour", 2000, 60 * minute],
      ];
  if (forRequest === "availability") list.push(["availability", 24, minute]);
  if (forRequest === "analytics") list.push(["analytics", 60, minute]);
  if (forRequest === "book") list.push(["book", 30, minute], ["book/day", 500, 1440 * minute]);
  return list;
}

const budgetArgs = { tenantId: v.id("tenants"), generation: v.number(), bucket };
// Keep the existing block marker on the ordinary bucket so a rollback can
// still honor the provider deadline. Save the interrupted local window once.
const blockedCount = Number.MAX_SAFE_INTEGER;
export const reserve = internalMutation({
  args: { ...budgetArgs, history: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const tenant = await ctx.db.get("tenants", args.tenantId);
    const conn = await getCalvana(ctx, args.tenantId);
    if (!conn || conn.generation !== args.generation || tenant?.status !== "active") {
      throw new ConvexError("Booking connection changed. Refresh and try again.");
    }
    const now = Date.now();
    const find = (name: string) => ctx.db.query("calvanaBudgets")
      .withIndex("by_tenantId_and_name", (q) => q.eq("tenantId", args.tenantId).eq("name", name))
      .unique();
    const all = await Promise.all(
      limits(args.bucket).map(async ([name, max, window]) => {
        const row = await find(name);
        // The first successful reservation after a short block restores the
        // remaining allowance in the same transaction that spends one unit.
        const source = row?.count === blockedCount && row.resetAt <= now ? await find(name + "/window") : row;
        const current = source && source.resetAt > now ? source : null;
        return {
          row,
          name,
          count: current?.count === blockedCount ? blockedCount : (current?.count ?? 0) + 1,
          // Optional booking comparisons share these exact counters with sync
          // and scheduling. Leave the last 10% of both read windows for live work.
          max: args.history && args.bucket === "read" ? Math.floor(max * 0.9) : max,
          resetAt: current?.resetAt ?? now + window,
        };
      }),
    );
    const blockedUntil = Math.max(...all.map((r) => r.count > r.max ? r.resetAt : 0));
    if (blockedUntil > now) return blockedUntil - now;
    for (const { row, name, count, resetAt } of all) {
      if (row) await ctx.db.patch("calvanaBudgets", row._id, { count, resetAt });
      else await ctx.db.insert("calvanaBudgets", { tenantId: args.tenantId, name, count, resetAt });
    }
    return 0;
  },
});

export const waitUntilReset = internalMutation({
  args: { ...budgetArgs, delayMs: v.number(), observedAt: v.optional(v.number()) },
  handler: async (ctx, { tenantId, bucket, generation, delayMs, observedAt }) => {
    if ((await getCalvana(ctx, tenantId))?.generation !== generation) return;
    // Count queueing and any retry against the original provider deadline.
    const resetAt = (observedAt ?? Date.now()) + Math.max(1000, delayMs);
    if (resetAt <= Date.now()) return;
    const find = (name: string) => ctx.db.query("calvanaBudgets")
      .withIndex("by_tenantId_and_name", (q) => q.eq("tenantId", tenantId).eq("name", name))
      .unique();
    const row = await find(bucket);
    if (row?.count === blockedCount && row.resetAt >= resetAt) return;
    if (row && row.count !== blockedCount) {
      const name = bucket + "/window";
      const saved = await find(name);
      const window = { resetAt: row.resetAt, count: row.count };
      if (saved) await ctx.db.patch("calvanaBudgets", saved._id, window);
      else await ctx.db.insert("calvanaBudgets", { tenantId, name, ...window });
    }
    const block = { count: blockedCount, resetAt };
    if (row) await ctx.db.patch("calvanaBudgets", row._id, block);
    else await ctx.db.insert("calvanaBudgets", { tenantId, name: bucket, ...block });
  },
});

// An exhausted Convex write conflict rolled back the reservation. Retry
// just that transaction, before spending any capacity or dispatching a GET.
async function reserveRead(take: () => Promise<number>, onRetry?: () => void) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await take();
    } catch (error) {
      if (attempt >= 2 || error instanceof ConvexError || !(error instanceof Error) ||
          !error.message.includes("changed while this mutation was being run")) throw error;
      onRetry?.();
      await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 50 + Math.random() * 50));
    }
  }
}

// Each inspection owns one queue. Only the budget mutations share a turn;
// the provider reads can run together, including later pages of a catalog.
export class CatalogReservations {
  private tail = Promise.resolve();
  private stopped = false;
  private readonly deadline = Date.now() + 60_000;
  retries = 0;

  constructor(readonly onScopeDenied?: (error: CalvanaError) => void) {}

  stop() {
    this.stopped = true;
  }

  take(reserve: () => Promise<number>) {
    const result = this.tail.then(async () => {
      try {
        const delay = await reserveRead(() => {
          if (this.stopped || Date.now() >= this.deadline) throw new ReservationError();
          return reserve();
        }, () => this.retries++);
        if (delay) this.stop();
        return delay;
      } catch (error) {
        throw error instanceof ReservationError ? error : new ReservationError(error);
      }
    });
    this.tail = result.then(() => undefined, () => this.stop());
    return result;
  }
}

export class ReservationError extends Error {
  constructor(readonly original?: unknown) {
    super("Catalog read reservation interrupted");
  }
}

export async function request(
  ctx: ActionCtx,
  conn: Doc<"calvanaConnections">,
  path: string,
  { history, catalog, beforeRead, beforeWrite, ...options }: NonNullable<Parameters<typeof calvanaRequest>[2]> & {
    beforeRead?: () => Promise<boolean>;
    beforeWrite?: () => Promise<void>;
    history?: boolean;
    catalog?: CatalogReservations;
  } = {},
): Promise<unknown> {
  const get = !options.method || options.method === "GET";
  const bucket: Bucket =
    path.endsWith("/availability") || path.endsWith("/route")
      ? "availability"
      : path.startsWith("/analytics/")
        ? "analytics"
        : get
          ? "read"
          : path === "/bookings"
            ? "book"
            : "write";
  const args = { tenantId: conn.tenantId, generation: conn.generation, bucket };
  const take = () => ctx.runMutation(internal.calvana.api.reserve, { ...args, history });
  const delay = catalog && bucket === "read" ? await catalog.take(take)
    : get ? await reserveRead(take) : await take();
  if (delay) throw new CalvanaError(429, "rate_limited", delay);
  let cooldown = 0;
  try {
    const key = await open(conn, "key", conn.key);
    // A reservation can retry. Recheck a queued import at dispatch, after
    // the last wait. Only a canceled read returns undefined.
    if (get && beforeRead && !await beforeRead()) return;
    if (!get && beforeWrite) await beforeWrite();
    return await calvanaRequest(key, path, {
      ...options,
      onRateLimit: ({ remaining, resetAfterMs }) => {
        if (remaining === 0) {
          catalog?.stop();
          cooldown = Math.max(1000, resetAfterMs);
        }
      },
    });
  } catch (error) {
    if (catalog && error instanceof CalvanaError && error.status === 403 && error.code === "insufficient_scope") {
      // Start the sync hold before the response's cooldown write can delay it.
      catalog.stop();
      catalog.onScopeDenied?.(error);
    }
    if (error instanceof CalvanaError && error.status === 429) {
      catalog?.stop();
      cooldown = Math.max(cooldown, error.retryAfterMs ?? 1000 + Math.floor(1000 * Math.random()), 1000);
      throw new CalvanaError(429, error.code, cooldown);
    }
    throw error;
  } finally {
    // RateLimit and Retry-After can describe the same response. Save the
    // longer delay once. A bookkeeping failure must never replay an HTTP write.
    if (cooldown) {
      const limit = { ...args, delayMs: cooldown, observedAt: Date.now() };
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (Date.now() >= limit.observedAt + cooldown) break;
          await ctx.runMutation(internal.calvana.api.waitUntilReset, limit);
          break;
        } catch (error) {
          if (attempt === 0 && !(error instanceof ConvexError)) continue;
          log.warn("calvana.cooldown", { tenantId: conn.tenantId, bucket, reason: "save_failed" });
          break;
        }
      }
    }
  }
}

export function providerError(error: unknown): ConvexError<string> {
  if (error instanceof ConvexError) return error;
  if (error instanceof CalvanaError) {
    if (error.status === 429) {
      return new ConvexError(
        "Calvana is busy. Try again in " + Math.ceil((error.retryAfterMs ?? 2000) / 1000) + "s.",
      );
    }
    return new ConvexError("Calvana could not complete this request (" + error.code + ").");
  }
  return new ConvexError("Could not verify the Calvana response. Check the connection and try again.");
}
