import { z } from "zod";
import { ConvexError, v } from "convex/values";
import { requireSystemAdminSession } from "../requireSystemAdmin";
import { requireIdentity } from "../requireIdentity";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  action,
  env,
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type MutationCtx,
} from "../_generated/server";
import {
  getCalvana,
  mayConnectScheduler,
  requireBookingAdmin,
  recordProviderChange,
} from "../lib/bookingProvider";
import { randomToken, sha256Hex } from "../lib/secretBox";
import { log } from "../lib/observability/log";
import { CatalogReservations, open, providerError, request, ReservationError, seal, tokenKey } from "./api";
import { approved, CATALOG_REFRESH_INTERVAL, needsApproval, readCatalog, readCatalogForms } from "./catalog";
import { inspectionStamp, rosterCandidates, sameForms } from "./rosterRefresh";
import { closeApproval } from "./routeHistory";
import { catalog } from "./schema";
import { CalvanaError, calvanaRequest } from "./client";

export const WEBHOOK_PREFIX = "/webhooks/calvana/c/";
const workspace = z.object({
  id: z.string().startsWith("wsp_"),
  name: z.string(),
  timezone: z.string(),
});
const endpoint = z.object({
  id: z.string().startsWith("whe_"),
  enabled: z.boolean(),
  url: z.string(),
  owner: z.object({ api_key_id: z.string().nullable() }),
  event_types: z.array(z.string()),
  filters: z.object({
    calendar_ids: z.array(z.string()),
    form_ids: z.array(z.string()),
    changed_by: z.string(),
  }),
});

function healthy(e: z.infer<typeof endpoint>) {
  return (
    e.enabled &&
    e.event_types.includes("*") &&
    !e.filters.calendar_ids.length &&
    !e.filters.form_ids.length &&
    e.filters.changed_by === "any"
  );
}

export const admin = internalQuery({
  args: {},
  handler: async (ctx) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const current = await getCalvana(ctx, tenant._id);
    const setup = await ctx.db
      .query("calvanaSetups")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", tenant._id))
      .unique();
    const retry =
      setup?.userId === userId && setup.sealedCallback && !setup.endpointId && setup.expiresAt > Date.now()
        ? setup
        : null;
    const version = tenant.status === "active" ? tenant.bookingProviderVersion ?? 0 : null;
    return { tenantId: tenant._id, userId, current, retry, version };
  },
});

export const current = internalQuery({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }) => {
    const tenant = await ctx.db.get("tenants", tenantId);
    return tenant?.status === "active" ? getCalvana(ctx, tenantId) : null;
  },
});

// An unverified replacement must never displace a working endpoint. Claim
// the workspace across tenants before asking Calvana to create anything.
export const begin = internalMutation({
  args: {
    workspaceId: v.string(),
    name: v.string(),
    timezone: v.string(),
    catalog,
    catalogReadAt: v.optional(v.number()),
    key: v.string(),
    routeHash: v.string(),
    generation: v.number(),
    sealedCallback: v.optional(v.string()),
    resume: v.optional(v.id("calvanaSetups")),
  },
  handler: async (ctx, args) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const tenantId = tenant._id;
    const existing = await getCalvana(ctx, tenantId);
    const other = await ctx.db
      .query("calvanaConnections")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", args.workspaceId))
      .unique();
    if (
      (other && other.tenantId !== tenantId) ||
      (existing && existing.workspaceId !== args.workspaceId) ||
      (existing?.generation ?? 0) + 1 !== args.generation
    ) {
      throw new ConvexError("Check the Calvana workspace. This account cannot be connected here.");
    }
    const pending = await ctx.db
      .query("calvanaSetups")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", args.workspaceId))
      .unique();
    const previous = await ctx.db
      .query("calvanaSetups")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
      .unique();
    if (args.resume) {
      if (
        pending?._id !== args.resume ||
        previous?._id !== args.resume ||
        previous.userId !== userId ||
        previous.routeHash !== args.routeHash ||
        previous.endpointId ||
        previous.expiresAt <= Date.now()
      ) {
        throw new ConvexError("Connection attempt changed. Check the current setup.");
      }
      await ctx.db.patch("calvanaSetups", args.resume, {
        catalog: args.catalog,
        catalogReadAt: args.catalogReadAt,
        name: args.name,
        timezone: args.timezone,
        attemptedAt: Date.now(),
      });
      return args.resume;
    }
    for (const setup of [pending, previous]) {
      if (setup && setup.expiresAt > Date.now()) {
        throw new ConvexError("A test is already pending. Wait for the signed webhook before retrying.");
      }
    }
    if (pending) await discardSetup(ctx, pending);
    if (previous && previous._id !== pending?._id) await discardSetup(ctx, previous);
    const { resume: _resume, ...setup } = args;
    return ctx.db.insert("calvanaSetups", {
      ...setup,
      tenantId,
      userId,
      attemptedAt: Date.now(),
      expiresAt: Date.now() + (args.sealedCallback ? 23 * 3_600_000 : 5 * 60_000),
    });
  },
});

export const provision = internalMutation({
  args: {
    id: v.id("calvanaSetups"),
    endpointId: v.string(),
    keyId: v.optional(v.string()),
    secret: v.string(),
  },
  handler: async (ctx, { id, ...values }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const setup = await ctx.db.get("calvanaSetups", id);
    if (!setup || setup.tenantId !== tenant._id || setup.userId !== userId || setup.expiresAt <= Date.now()) {
      throw new ConvexError("Connection attempt expired.");
    }
    await ctx.db.patch("calvanaSetups", id, {
      ...values,
      sealedCallback: undefined,
      expiresAt: Date.now() + 5 * 60_000,
    });
  },
});

export const abandon = internalMutation({
  args: { id: v.id("calvanaSetups") },
  handler: async (ctx, { id }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const setup = await ctx.db.get("calvanaSetups", id);
    if (setup && setup.tenantId === tenant._id && setup.userId === userId) {
      await discardSetup(ctx, setup);
    }
  },
});

export const connect = action({
  args: { apiKey: v.string() },
  handler: async (ctx, args): Promise<void> => {
    await requireIdentity(ctx);
    const { tenantId, current, retry } = await ctx.runQuery(internal.calvana.connections.admin);
    tokenKey();
    const site = env.CONVEX_SITE_URL?.replace(/\/+$/, "");
    const key = args.apiKey.trim();
    if (!site || !key || key.length > 1024) throw new ConvexError("Enter a valid Calvana workspace API key.");
    let id: Id<"calvanaSetups"> | undefined;
    try {
      const ws = workspace.parse(await calvanaRequest(key, "/workspace"));
      const scope = { tenantId, workspaceId: ws.id };
      if (current && current.workspaceId !== ws.id) {
        throw new ConvexError("Use a key from the connected Calvana workspace.");
      }
      const catalogReadAt = Date.now();
      const snapshot = await readCatalog((path, query) => calvanaRequest(key, path, { query }));
      // Probe reads before subscribing to '*'. Calvana otherwise silently
      // leaves out event families that the credential cannot read.
      for (const path of ["/bookings", "/prospects", "/submissions", "/events", "/webhook_endpoints"]) {
        await calvanaRequest(key, path, { query: { limit: 1 } });
      }
      if (retry && (retry.workspaceId !== ws.id || (await open(scope, "key", retry.key)) !== key)) {
        throw new ConvexError("Retry with the same key to finish the interrupted Calvana setup.");
      }
      let reuse = false;
      if (current && !retry) {
        // A roll retains the API key ID, endpoints and idempotency history.
        // Calvana masks the callback path for every other credential.
        try {
          const prior = endpoint.parse(await calvanaRequest(key, "/webhook_endpoints/" + current.endpointId));
          reuse =
            prior.id === current.endpointId &&
            healthy(prior) &&
            prior.url.startsWith(site + WEBHOOK_PREFIX) &&
            (await sha256Hex(prior.url.slice((site + WEBHOOK_PREFIX).length))) === current.routeHash;
        } catch (error) {
          if (
            !(error instanceof CalvanaError) ||
            !["not_endpoint_owner", "resource_not_found", "endpoint_owner_revoked"].includes(error.code)
          )
            throw error;
        }
      }
      const url = retry?.sealedCallback
        ? await open(scope, "callback", retry.sealedCallback)
        : site + WEBHOOK_PREFIX + randomToken();
      if (!url.startsWith(site + WEBHOOK_PREFIX))
        throw new ConvexError("The webhook site changed. Check the prior endpoint.");
      const routeHash =
        reuse && current ? current.routeHash : await sha256Hex(url.slice((site + WEBHOOK_PREFIX).length));
      id = await ctx.runMutation(internal.calvana.connections.begin, {
        workspaceId: ws.id,
        name: ws.name,
        timezone: ws.timezone,
        catalog: snapshot,
        catalogReadAt,
        key: await seal(scope, "key", key),
        routeHash,
        generation: (current?.generation ?? 0) + 1,
        sealedCallback: reuse ? undefined : await seal(scope, "callback", url),
        resume: retry?._id,
      });
      let endpointId: string;
      if (reuse && current) {
        endpointId = current.endpointId;
        await ctx.runMutation(internal.calvana.connections.provision, {
          id,
          endpointId,
          keyId: current.keyId,
          secret: current.secret,
        });
      } else {
        const created = endpoint
          .extend({ secret: z.string().startsWith("whsec_") })
          .parse(
            await calvanaRequest(key, "/webhook_endpoints", {
              method: "POST",
              idempotencyKey: "connect-" + id,
              body: { url, description: "Magnus CRM", event_types: ["*"], filters: { changed_by: "any" } },
            }),
          );
        if (!healthy(created) || created.url !== url)
          throw new ConvexError("Check the Calvana webhook configuration.");
        endpointId = created.id;
        await ctx.runMutation(internal.calvana.connections.provision, {
          id,
          endpointId,
          keyId: created.owner.api_key_id ?? undefined,
          secret: await seal(scope, "secret", created.secret),
        });
      }
      await calvanaRequest(key, "/webhook_endpoints/" + endpointId + "/test", {
        method: "POST",
        idempotencyKey: "verify-" + id,
        body: { type: "booking.created" },
      });
    } catch (error) {
      // A lost POST response is ambiguous. Keep the encrypted callback and
      // intent so a retry can replay the original endpoint creation.
      if (
        id &&
        error instanceof CalvanaError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.code !== "idempotency_key_in_use" &&
        error.status !== 429
      ) {
        await ctx.runMutation(internal.calvana.connections.abandon, { id });
      }
      throw providerError(error);
    }
  },
});

export const route = internalQuery({
  args: { routeHash: v.string() },
  handler: async (ctx, { routeHash }) => {
    const active = await ctx.db
      .query("calvanaConnections")
      .withIndex("by_routeHash", (q) => q.eq("routeHash", routeHash))
      .unique();
    const pending = await ctx.db
      .query("calvanaSetups")
      .withIndex("by_routeHash", (q) => q.eq("routeHash", routeHash))
      .unique();
    const row = active ?? (pending && pending.expiresAt > Date.now() ? pending : null);
    if (!row) return null;
    return {
      tenantId: row.tenantId,
      workspaceId: row.workspaceId,
      secret: row.secret,
      setupId: pending?._id,
      live: !!active,
      generation: row.generation,
    };
  },
});

export const verify = internalMutation({
  args: { id: v.id("calvanaSetups"), routeHash: v.string(), workspaceId: v.string() },
  handler: async (ctx, { id, routeHash, workspaceId }) => {
    const setup = await ctx.db.get("calvanaSetups", id);
    if (
      !setup?.secret ||
      !setup.endpointId ||
      setup.expiresAt <= Date.now() ||
      setup.routeHash !== routeHash ||
      setup.workspaceId !== workspaceId
    )
      return false;
    const { tenantId, userId } = setup;
    const user = await ctx.db.get("users", userId);
    const tenant = await ctx.db.get("tenants", tenantId);
    if (
      !user?.isActive ||
      user.tenantId !== tenantId ||
      !tenant ||
      (user.role !== "tenant_master" && user.role !== "tenant_admin") ||
      !mayConnectScheduler(tenant, userId)
    )
      return false;
    const old = await getCalvana(ctx, tenantId);
    const other = await ctx.db
      .query("calvanaConnections")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspaceId))
      .unique();
    if (other?._id !== old?._id || (old?.generation ?? 0) + 1 !== setup.generation) return false;
    const now = Date.now();
    // The signed test verifies delivery. Its arrival time says nothing
    // about the catalog, which can refresh while the test is in flight.
    const readAt = setup.catalogReadAt ?? setup.attemptedAt ?? setup._creationTime;
    const lastGood = old?.lastGoodCatalogAt ?? old?.checkedAt ?? readAt;
    const newer = old && lastGood > readAt;
    const checkedAt = Math.max(lastGood, readAt);
    const catalog = newer ? old.catalog : setup.catalog;
    const values = {
      tenantId,
      workspaceId,
      routeHash,
      name: setup.name,
      timezone: newer ? old.timezone : setup.timezone,
      key: setup.key,
      keyId: setup.keyId,
      endpointId: setup.endpointId,
      secret: setup.secret,
      generation: setup.generation,
      catalog,
      connectedAt: old?.connectedAt ?? setup._creationTime,
      verifiedAt: now,
      checkedAt,
      lastGoodCatalogAt: checkedAt,
      error: undefined,
      syncError: undefined,
      ...(old?.error
        ? {
            syncCursor: undefined,
            syncSince: Math.max(old.connectedAt - 1, now - 30 * 86_400_000),
            snapshotCursor: undefined,
            snapshotSince: undefined,
            snapshotStartedAt: undefined,
          }
        : {}),
      approvedAt: old && !needsApproval(old, catalog) ? old.approvedAt : undefined,
    };
    if (old?.approvedAt && !values.approvedAt) await closeApproval(ctx, old);
    if (old && old.endpointId !== setup.endpointId) await disableLater(ctx, old);
    if (old) await ctx.db.patch("calvanaConnections", old._id, values);
    else await ctx.db.insert("calvanaConnections", values);
    await ctx.db.delete("calvanaSetups", id);
    const first = tenant.status !== "active";
    if (first)
      await ctx.db.patch("tenants", tenantId, {
        status: "active",
        onboardingCompletedAt: tenant.onboardingCompletedAt ?? now,
      });
    await recordProviderChange(ctx, tenant, userId, "connection", first ? { selected: "calvana" } : {});
    return true;
  },
});

export const inspectionSource = internalQuery({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }) => {
    const tenant = await ctx.db.get("tenants", tenantId);
    if (tenant?.status !== "active") return null;
    const current = await getCalvana(ctx, tenantId);
    return current && { current, version: tenant.bookingProviderVersion ?? 0 };
  },
});

export const updateCatalog = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    generation: v.number(),
    checkedAt: v.number(),
    catalog: v.optional(catalog),
    error: v.optional(v.string()),
    timezone: v.optional(v.string()),
    inspection: v.optional(v.object({
      stamp: v.string(),
      version: v.union(v.number(), v.null()),
      forms: v.optional(v.union(v.literal("same"), v.literal("changed"), v.literal("interrupted"))),
    })),
  },
  handler: async (ctx, args) => {
    const conn = await getCalvana(ctx, args.tenantId);
    if (!conn || conn.generation !== args.generation) return "stale";
    if (conn.checkedAt > args.checkedAt) {
      // A newer failed check cannot clear a denial that was still in flight.
      // Preserve the newer timestamp and never undo a later successful check.
      if (args.error === "insufficient_scope" && conn.error && conn.error !== args.error &&
          (conn.lastGoodCatalogAt ?? 0) <= args.checkedAt) {
        await ctx.db.patch("calvanaConnections", conn._id, { error: args.error });
        return "updated";
      }
      return "stale";
    }
    if (conn.checkedAt === args.checkedAt && conn.error === "insufficient_scope" && !args.error) return "stale";
    const changed = args.catalog && needsApproval(conn, args.catalog);
    if (changed) await closeApproval(ctx, conn);
    await ctx.db.patch("calvanaConnections", conn._id, {
      // Only a complete successful inspection can establish that the event
      // log is visible again. A different error must not restart polling.
      error: args.error && conn.error === "insufficient_scope" ? conn.error : args.error,
      checkedAt: args.checkedAt,
      lastGoodCatalogAt: args.catalog && !args.error ? args.checkedAt : conn.lastGoodCatalogAt ?? conn.checkedAt,
      // An endpoint can stay healthy while Calvana silently filters event
      // families. Rewind the retained log after permissions are restored.
      ...(!args.error && conn.error
        ? {
            syncCursor: undefined,
            syncSince: Math.max(conn.connectedAt - 1, Date.now() - 30 * 86_400_000),
            snapshotCursor: undefined,
            snapshotSince: undefined,
            snapshotStartedAt: undefined,
          }
        : {}),
      ...(args.catalog ? { catalog: args.catalog, timezone: args.timezone ?? conn.timezone } : {}),
      ...(changed ? { approvedAt: undefined } : {}),
    });
    return !args.error && conn.error ? "rewound" : "updated";
  },
});

function temporary(error: unknown) {
  return error instanceof ReservationError || (error instanceof CalvanaError &&
    (error.status === 429 || error.status >= 500 ||
      (error.status === 0 && (error.code === "network_error" || error.code === "request_timeout"))));
}

export async function inspectCatalog(
  ctx: ActionCtx, conn: Doc<"calvanaConnections">, version: number | null, scheduled = false,
) {
  const { tenantId, generation } = conn;
  const checkedAt = Date.now();
  const stamp = await inspectionStamp(conn);
  let denial: { error: CalvanaError; at: number } | undefined;
  const holds: Promise<boolean>[] = [];
  const catalog = new CatalogReservations((error) => {
    // A successful inspection must have started strictly after the denial.
    // Submit each hold immediately. Retry the latest if it failed to persist.
    denial = { error, at: Date.now() };
    holds.push(ctx.runMutation(internal.calvana.connections.updateCatalog, {
      tenantId, generation, checkedAt: denial.at, error: error.code,
    }).then(() => true, () => false));
  });
  const read = (path: string, query?: Record<string, string | number | undefined>) =>
    request(ctx, conn, path, { query, catalog });
  const failures: unknown[] = [];
  const failed = (error: unknown) => {
    // A single unavailable endpoint does not tell us whether the other
    // permissions still work. Keep probing unless we lost budget or access.
    if (error instanceof ReservationError ||
        (error instanceof CalvanaError && [401, 403, 429].includes(error.status))) catalog.stop();
    failures.push(error);
    return null;
  };
  const restore = () => new ConvexError("Restore the Calvana endpoint or reconnect the workspace.");
  // Validate each response as it arrives. A transient failure must not hide
  // a revoked permission or a changed endpoint in another in-flight read.
  const [ws, snapshot] = await Promise.all([
    read("/workspace").then((raw) => {
      const value = workspace.parse(raw);
      if (value.id !== conn.workspaceId) throw restore();
      return value;
    }).catch(failed),
    readCatalog(read, failed).catch(failed),
    read("/webhook_endpoints/" + conn.endpointId).then(async (raw) => {
      const e = endpoint.parse(raw);
      const prefix = env.CONVEX_SITE_URL + WEBHOOK_PREFIX;
      if (!healthy(e) || e.id !== conn.endpointId || (conn.keyId && e.owner.api_key_id !== conn.keyId) ||
          !e.url.startsWith(prefix) || (await sha256Hex(e.url.slice(prefix.length))) !== conn.routeHash) throw restore();
    }).catch(failed),
    ...["/bookings", "/submissions", "/prospects"].map((path) => read(path, { limit: 1 }).catch(failed)),
  ]);
  // Catalog lists are paginated independently. A simultaneous form edit
  // may first be visible only after we have read the new calendar hosts.
  let forms: "same" | "changed" | "interrupted" | undefined;
  if (!failures.length && snapshot && conn.mappings && approved(conn, checkedAt) &&
      (conn.rosterPending || needsApproval(conn, snapshot)) &&
      rosterCandidates(conn.catalog, snapshot, conn.mappings, conn.rosterPending?.calendarIds).kind === "candidate") {
    try {
      const repeated = await readCatalogForms(read, snapshot);
      forms = sameForms(snapshot.forms, repeated, conn.mappings) ? "same" : "changed";
      // A manual reviewer must see the later edit, even when the host
      // difference was enough on its own to withdraw the old approval.
      snapshot.forms = repeated;
    } catch (error) {
      if (temporary(error) && !(error instanceof ReservationError && error.original !== undefined)) {
        forms = "interrupted";
        log.warn("calvana.catalog.confirmation", {
          tenantId, scheduled, reason: error instanceof CalvanaError ? error.code : "reservation",
        });
      } else failed(error);
    }
  }
  const scope = { tenantId, generation, checkedAt };
  const stats = { tenantId, scheduled, reservationRetries: catalog.retries, durationMs: Date.now() - checkedAt };
  if (failures.length || !ws || !snapshot) {
    // Sync must stop for a confirmed scope denial even when a malformed
    // catalog row arrived first. CalvanaError only carries allowlisted codes.
    const error = denial?.error ?? failures.find((e) => !temporary(e)) ??
      failures.find((e) => !(e instanceof ReservationError) || e.original !== undefined) ?? failures[0];
    const transient = temporary(error);
    const reason = error instanceof ReservationError ? "reservation" :
      error instanceof CalvanaError ? error.code : "configuration_changed";
    log.warn("calvana.catalog.refresh", { ...stats, reason, outcome: transient ? "interrupted" : "invalid" });
    const held = (await Promise.all(holds)).at(-1);
    if (!transient && !held) {
      await ctx.runMutation(internal.calvana.connections.updateCatalog, {
        ...scope, checkedAt: denial?.at ?? checkedAt, error: reason,
      });
    }
    if (error instanceof ReservationError) {
      if (error.original instanceof ConvexError) throw error.original;
      throw new ConvexError("The Calvana refresh was interrupted. Try again shortly.");
    }
    throw providerError(error);
  }
  // A failed database write says nothing about the validity of the provider.
  const outcome = await ctx.runMutation(internal.calvana.connections.updateCatalog, {
    ...scope, catalog: snapshot, timezone: ws.timezone, inspection: { stamp, version, forms },
  });
  log.info("calvana.catalog.refresh", { ...stats, outcome });
}

export const refresh = action({
  args: {},
  handler: async (ctx): Promise<void> => {
    await requireIdentity(ctx);
    const { current, version } = await ctx.runQuery(internal.calvana.connections.admin);
    if (!current) throw new ConvexError("Connect Calvana first.");
    await inspectCatalog(ctx, current, version);
  },
});

export const refreshScheduled = internalAction({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }) => {
    const source = await ctx.runQuery(internal.calvana.connections.inspectionSource, { tenantId });
    if (!source || Date.now() - source.current.checkedAt < CATALOG_REFRESH_INTERVAL) return;
    await inspectCatalog(ctx, source.current, source.version, true);
  },
});

type RegisteredEndpoint = Pick<
  Doc<"calvanaConnections">,
  "tenantId" | "workspaceId" | "key" | "routeHash" | "endpointId"
>;

// Endpoint URLs contain a routing token. Never act on a URL pointing away
// from the registered callback, even if the saved API key can still edit it.
type CleanupTarget = Omit<RegisteredEndpoint, "endpointId"> & { endpointId?: string };

// An endpoint POST may have succeeded even when its response was lost.
// Find only the exact callback reserved for this attempt, never another
// endpoint on the same site. Never issue a new POST during teardown.
async function findEndpoint(key: string, target: CleanupTarget, prefix: string) {
  const result = z.object({
    data: z.array(endpoint.pick({ id: true, url: true })),
    has_more: z.boolean(),
    next_cursor: z.string().nullish(),
  });
  let cursor: string | undefined;
  do {
    const page = result.parse(
      await calvanaRequest(key, "/webhook_endpoints", { query: { limit: 200, cursor } }),
    );
    for (const item of page.data) {
      if (
        item.url.startsWith(prefix) &&
        (await sha256Hex(item.url.slice(prefix.length))) === target.routeHash
      )
        return item.id;
    }
    if (!page.has_more) return;
    if (!page.next_cursor || page.next_cursor === cursor)
      throw new ConvexError("Check the Calvana endpoint list.");
    cursor = page.next_cursor;
  } while (cursor);
}

async function removeEndpoint(target: CleanupTarget, mode: "disable" | "delete") {
  const key = await open(target, "key", target.key);
  if (!env.CONVEX_SITE_URL) throw new ConvexError("Check the Calvana callback site.");
  const prefix = env.CONVEX_SITE_URL.replace(/\/+$/, "") + WEBHOOK_PREFIX;
  const endpointId = target.endpointId ?? (await findEndpoint(key, target, prefix));
  if (!endpointId) return;
  const path = "/webhook_endpoints/" + endpointId;
  try {
    const remote = endpoint
      .pick({ id: true, url: true, enabled: true })
      .parse(await calvanaRequest(key, path));
    if (
      remote.id !== endpointId ||
      !remote.url.startsWith(prefix) ||
      (await sha256Hex(remote.url.slice(prefix.length))) !== target.routeHash
    ) {
      throw new ConvexError("Review the changed Calvana webhook address before cleanup.");
    }
    if (mode === "delete") await calvanaRequest(key, path, { method: "DELETE" });
    else if (remote.enabled) await calvanaRequest(key, path, { method: "PATCH", body: { enabled: false } });
  } catch (error) {
    if (error instanceof CalvanaError && error.status === 404 && error.code === "resource_not_found") return;
    throw providerError(error);
  }
}

// A successful key replacement can leave deliveries going to an obsolete
// callback. Pause it only after the new signed test commits. Keep remote
// delivery history and never revoke either API key or the selected provider.
async function disableLater(ctx: MutationCtx, target: CleanupTarget) {
  const { tenantId, workspaceId, key, routeHash, endpointId } = target;
  await ctx.scheduler.runAfter(0, internal.calvana.connections.disableUnused, {
    tenantId,
    workspaceId,
    key,
    routeHash,
    endpointId,
  });
}

export async function discardSetup(ctx: MutationCtx, setup: Doc<"calvanaSetups">) {
  if (setup.endpointId || (setup.sealedCallback && setup.expiresAt <= Date.now())) {
    const active = await getCalvana(ctx, setup.tenantId);
    if (!setup.endpointId || active?.endpointId !== setup.endpointId) await disableLater(ctx, setup);
  }
  await ctx.db.delete("calvanaSetups", setup._id);
}

export const disableUnused = internalAction({
  args: {
    tenantId: v.id("tenants"),
    workspaceId: v.string(),
    key: v.string(),
    routeHash: v.string(),
    endpointId: v.optional(v.string()),
  },
  handler: async (ctx, target): Promise<void> => {
    const route = await ctx.runQuery(internal.calvana.connections.route, { routeHash: target.routeHash });
    if (route) return;
    await removeEndpoint(target, "disable");
  },
});

export const resetTargets = internalQuery({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, { tenantId }): Promise<CleanupTarget[]> => {
    const tenant = await ctx.db.get("tenants", tenantId);
    if (tenant?.status !== "suspended")
      throw new ConvexError("Suspend the workspace before removing its webhooks.");
    const conn = await getCalvana(ctx, tenantId);
    const pending = await ctx.db
      .query("calvanaSetups")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
      .unique();
    const targets: CleanupTarget[] = [];
    // Allow a previously dispatched POST to finish before its callback is
    // looked up. Once suspended no new setup or retry can reserve a send.
    if (
      pending?.sealedCallback &&
      !pending.endpointId &&
      (pending.attemptedAt ?? pending._creationTime) > Date.now() - 15_000
    ) {
      throw new ConvexError("A Calvana endpoint request is still running. Retry the reset shortly.");
    }
    // A key roll can leave only the incoming credential usable.
    for (const item of [pending, conn]) {
      if (!item || (!item.endpointId && !("sealedCallback" in item && item.sealedCallback))) continue;
      const { workspaceId, endpointId, routeHash, key } = item;
      if (
        !targets.some(
          (t) => t.workspaceId === workspaceId && t.endpointId === endpointId && t.routeHash === routeHash,
        )
      ) {
        targets.push({ tenantId, workspaceId, key, routeHash, endpointId });
      }
    }
    return targets;
  },
});

export const cleanupForReset = internalAction({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, args): Promise<void> => {
    requireSystemAdminSession(await ctx.auth.getUserIdentity());
    const targets = await ctx.runQuery(internal.calvana.connections.resetTargets, args);
    for (const target of targets) await removeEndpoint(target, "delete");
  },
});
