import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { env, internalMutation, type ActionCtx } from "../_generated/server";
import { openSecret, sealSecret } from "../lib/secretBox";
import { getCalvana } from "../lib/bookingProvider";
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
export const reserve = internalMutation({
  args: { ...budgetArgs, history: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const tenant = await ctx.db.get("tenants", args.tenantId);
    const conn = await getCalvana(ctx, args.tenantId);
    if (!conn || conn.generation !== args.generation || tenant?.status !== "active") {
      throw new ConvexError("Booking connection changed. Refresh and try again.");
    }
    const now = Date.now();
    const all = await Promise.all(
      limits(args.bucket).map(async ([name, max, window]) => {
        const row = await ctx.db
          .query("calvanaBudgets")
          .withIndex("by_tenantId_and_name", (q) => q.eq("tenantId", args.tenantId).eq("name", name))
          .unique();
        const current = row && row.resetAt > now ? row : null;
        return {
          row,
          name,
          count: (current?.count ?? 0) + 1,
          // Optional booking comparisons share these exact counters with sync
          // and scheduling. Leave the last 10% of both read windows for live work.
          max: args.history && args.bucket === "read" ? Math.floor(max * 0.9) : max,
          resetAt: current?.resetAt ?? now + window,
        };
      }),
    );
    const blocked = all.find((r) => r.count > r.max);
    if (blocked) return blocked.resetAt - now;
    for (const { row, name, count, resetAt } of all) {
      if (row) await ctx.db.patch("calvanaBudgets", row._id, { count, resetAt });
      else await ctx.db.insert("calvanaBudgets", { tenantId: args.tenantId, name, count, resetAt });
    }
    return 0;
  },
});

export const waitUntilReset = internalMutation({
  args: { ...budgetArgs, delayMs: v.number() },
  handler: async (ctx, { tenantId, bucket, generation, delayMs }) => {
    if ((await getCalvana(ctx, tenantId))?.generation !== generation) return;
    const row = await ctx.db
      .query("calvanaBudgets")
      .withIndex("by_tenantId_and_name", (q) => q.eq("tenantId", tenantId).eq("name", bucket))
      .unique();
    if (row)
      await ctx.db.patch("calvanaBudgets", row._id, {
        count: Number.MAX_SAFE_INTEGER,
        resetAt: Date.now() + Math.max(1000, delayMs),
      });
  },
});

export async function request(
  ctx: ActionCtx,
  conn: Doc<"calvanaConnections">,
  path: string,
  { history, ...options }: NonNullable<Parameters<typeof calvanaRequest>[2]> & { history?: boolean } = {},
): Promise<unknown> {
  const bucket: Bucket =
    path.endsWith("/availability") || path.endsWith("/route")
      ? "availability"
      : path.startsWith("/analytics/")
        ? "analytics"
        : !options.method || options.method === "GET"
          ? "read"
          : path === "/bookings"
            ? "book"
            : "write";
  const args = { tenantId: conn.tenantId, generation: conn.generation, bucket };
  const delay = await ctx.runMutation(internal.calvana.api.reserve, { ...args, history });
  if (delay) throw new CalvanaError(429, "rate_limited", delay);
  const block = (delayMs: number) =>
    ctx.runMutation(internal.calvana.api.waitUntilReset, { ...args, delayMs });
  try {
    return await calvanaRequest(await open(conn, "key", conn.key), path, {
      ...options,
      onRateLimit: async ({ remaining, resetAfterMs }) => {
        if (remaining === 0) await block(resetAfterMs);
      },
    });
  } catch (error) {
    if (error instanceof CalvanaError && error.status === 429) {
      await block(error.retryAfterMs ?? 1000 + Math.floor(1000 * Math.random()));
    }
    throw error;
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
