import { v } from "convex/values";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { requireTenantUser } from "../requireTenantUser";
import { PERMISSIONS } from "../lib/permissions";
import { rejectRequest } from "../lib/observability/errors";
import { log } from "../lib/observability/log";
import { readLiveQueryRows, type LiveReadState } from "../lib/liveQueryBounds";
import { recordingView, toRecordingView } from "./recordings";
import { fathomConfigured } from "./config";
import {
  approvalBlocker,
  listingEmails,
  normalizeRecorderEmail,
  recorderVerdict,
} from "./ownership";
import { reopenedHistory, startDisconnect, withPreviousEmail } from "./grantLifecycle";

/**
 * Per-closer Fathom connections (docs/reviews/fathom-closer-oauth.html):
 * what Profile and Settings → Fathom read, and the changes a closer or an
 * admin can make. Tokens never leave the server; these return status only.
 */

const ADMIN_ROLES = [...PERMISSIONS["settings:manage"]];

export const connectionStatus = v.union(
  v.literal("active"),
  v.literal("needs_reconnect"),
  v.literal("disconnecting"),
  v.literal("disconnected"),
);

export const candidateView = v.object({
  email: v.string(),
  name: v.optional(v.string()),
  seenAt: v.number(),
  callTitle: v.optional(v.string()),
  recordingStartAt: v.optional(v.number()),
  matchedOwnMeeting: v.boolean(),
});

export const connectionView = v.object({
  connectionId: v.id("fathomCloserConnections"),
  grantId: v.optional(v.id("fathomGrants")),
  status: connectionStatus,
  accountEmail: v.optional(v.string()),
  provenBy: v.optional(v.union(v.literal("magnus_email"), v.literal("admin"))),
  candidate: v.optional(candidateView),
  // Set when the candidate can't be approved any more, with the reason.
  candidateBlockedReason: v.optional(v.string()),
  // An approved login that stopped counting: it's now someone's Magnus email.
  approvalInvalid: v.optional(v.boolean()),
  connectedAt: v.optional(v.number()),
  statusChangedAt: v.optional(v.number()),
  lastWebhookAt: v.optional(v.number()),
  lastSyncedAt: v.optional(v.number()),
  lastOwnRecordingAt: v.optional(v.number()),
  historyImporting: v.boolean(),
  // A history import left unfinished while the connection waits for Reconnect.
  historyPaused: v.optional(v.boolean()),
  lastErrorCode: v.optional(v.string()),
  otherRecorderDrops: v.number(),
});
export type ConnectionView = typeof connectionView.type;

/**
 * The history import's receipts still being processed or waiting to retry:
 * the rate isn't settled until they are, even after the last page was listed.
 */
async function historyInFlight(ctx: QueryCtx | MutationCtx, grantId: Id<"fathomGrants">) {
  const pending = await ctx.db
    .query("fathomWebhookEvents")
    .withIndex("by_grantId_and_fromHistory_and_status_and_nextAttemptAt", (q) =>
      q.eq("grantId", grantId).eq("fromHistory", true).eq("status", "pending"),
    )
    .first();
  if (pending) return true;
  // A failed one counts only while a retry is scheduled.
  const retrying = await ctx.db
    .query("fathomWebhookEvents")
    .withIndex("by_grantId_and_fromHistory_and_status_and_nextAttemptAt", (q) =>
      q.eq("grantId", grantId).eq("fromHistory", true).eq("status", "failed").gt("nextAttemptAt", 0),
    )
    .first();
  return retrying !== null;
}

/** The safe view of one connection and its current grant. */
export async function toConnectionView(
  ctx: QueryCtx | MutationCtx,
  connection: Doc<"fathomCloserConnections">,
): Promise<ConnectionView> {
  const grant = connection.currentGrantId
    ? await ctx.db.get("fathomGrants", connection.currentGrantId)
    : null;
  const live = grant?.state === "active" ? grant : null;
  const candidateBlockedReason = live?.candidate
    ? await approvalBlocker(ctx, {
        tenantId: connection.tenantId,
        connectionId: connection._id,
        email: live.candidate.email,
      })
    : null;
  const approvalInvalid =
    live?.provenBy === "admin" &&
    live.provenEmail !== undefined &&
    (await recorderVerdict(ctx, live, live.provenEmail)) !== "own";
  // The last page may be listed while its receipts are still being processed.
  const importUnfinished = live
    ? Boolean(live.history) || (await historyInFlight(ctx, live._id))
    : false;
  return {
    connectionId: connection._id,
    ...(live ? { grantId: live._id } : {}),
    status: connection.status,
    ...(connection.accountEmail ? { accountEmail: connection.accountEmail } : {}),
    ...(live?.provenBy ? { provenBy: live.provenBy } : {}),
    ...(live?.candidate ? { candidate: live.candidate } : {}),
    ...(candidateBlockedReason ? { candidateBlockedReason } : {}),
    ...(approvalInvalid ? { approvalInvalid: true } : {}),
    connectedAt: connection.connectedAt,
    statusChangedAt: connection.statusChangedAt,
    lastWebhookAt: connection.lastWebhookAt,
    lastSyncedAt: connection.lastSyncedAt,
    lastOwnRecordingAt: connection.lastOwnRecordingAt,
    // Only while the connection works: Reconnect pauses the import.
    historyImporting: connection.status === "active" && importUnfinished,
    ...(connection.status === "needs_reconnect" && importUnfinished ? { historyPaused: true } : {}),
    lastErrorCode: connection.lastErrorCode,
    otherRecorderDrops: live?.otherRecorderDrops ?? 0,
  };
}

export async function connectionForUser(
  ctx: QueryCtx | MutationCtx,
  tenantId: Id<"tenants">,
  userId: Id<"users">,
) {
  return await ctx.db
    .query("fathomCloserConnections")
    .withIndex("by_tenantId_and_userId", (q) =>
      q.eq("tenantId", tenantId).eq("userId", userId),
    )
    .unique();
}

/**
 * Every active closer in the tenant with their connection, for the admin
 * table, MCP health and setup. Bounded; `capped` means the list is partial.
 */
export async function closerConnectionRows(
  ctx: QueryCtx,
  tenantId: Id<"tenants">,
  state?: LiveReadState,
): Promise<{
  rows: Array<{
    user: Doc<"users">;
    connection: ConnectionView | null;
  }>;
  capped: boolean;
}> {
  const users = await readLiveQueryRows(
    ctx.db
      .query("users")
      .withIndex("by_tenantId_and_isActive", (q) =>
        q.eq("tenantId", tenantId).eq("isActive", true),
      ),
    200,
    state,
  );
  const rows = [];
  for (const user of users.rows) {
    if (user.role !== "closer") continue;
    const connection = await connectionForUser(ctx, tenantId, user._id);
    rows.push({
      user,
      connection: connection ? await toConnectionView(ctx, connection) : null,
    });
  }
  return { rows, capped: users.capped };
}

/** The signed-in closer's own connection, for the Profile card. */
export const mine = query({
  args: {},
  returns: v.object({
    configured: v.boolean(),
    magnusEmail: v.string(),
    connection: v.union(v.null(), connectionView),
  }),
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, ["closer"]);
    const user = await ctx.db.get("users", actor.userId);
    const connection = await connectionForUser(ctx, actor.tenantId, actor.userId);
    const view = connection ? await toConnectionView(ctx, connection) : null;
    // The admin's reason names another person; a closer only learns it's taken.
    if (view?.candidateBlockedReason)
      view.candidateBlockedReason = "This login belongs to someone else in Magnus.";
    return {
      configured: fathomConfigured(),
      magnusEmail: user?.email ?? "",
      connection: view,
    };
  },
});

/** What Settings → Fathom and the Integrations card need beyond the closers table. */
export const settings = query({
  args: {},
  returns: v.object({
    configured: v.boolean(),
    closerCount: v.number(),
    connectedCount: v.number(),
    waitingApprovalCount: v.number(),
    needsReconnectCount: v.number(),
    // "split": known to hold several calls, so it opens the split dialog and is never assigned whole.
    unmatched: v.array(
      v.object({
        ...recordingView.fields,
        kind: v.union(v.literal("split"), v.literal("unmatched")),
        partsRevision: v.number(),
      }),
    ),
    capped: v.boolean(),
  }),
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const closers = await closerConnectionRows(ctx, actor.tenantId);
    const unmatched = await readLiveQueryRows(
      ctx.db
        .query("callRecordings")
        .withIndex("by_tenantId_and_matchStatus_and_createdAt", (q) =>
          q.eq("tenantId", actor.tenantId).eq("matchStatus", "unmatched"),
        )
        .order("desc"),
      50,
    );
    const connections = closers.rows.flatMap((r) => (r.connection ? [r.connection] : []));
    return {
      configured: fathomConfigured(),
      closerCount: closers.rows.length,
      connectedCount: connections.filter((c) => c.status === "active").length,
      waitingApprovalCount: connections.filter(
        (c) => c.status === "active" && c.candidate && !c.candidateBlockedReason,
      ).length,
      needsReconnectCount: connections.filter((c) => c.status === "needs_reconnect").length,
      unmatched: unmatched.rows.map((row) => ({
        ...toRecordingView(row),
        kind: row.scope === "shared" ? ("split" as const) : ("unmatched" as const),
        partsRevision: row.partsRevision ?? 0,
      })),
      capped: closers.capped || unmatched.capped,
    };
  },
});

/** The closer disconnects their own Fathom. */
export const disconnectMine = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, ["closer"]);
    const connection = await connectionForUser(ctx, actor.tenantId, actor.userId);
    if (!connection) return null;
    await startDisconnect(ctx, connection, { reason: "self", byUserId: actor.userId });
    log.info("fathom.connection.disconnect_started", {
      tenantId: actor.tenantId,
      connectionId: connection._id,
      reason: "self",
    });
    return null;
  },
});

async function adminConnection(
  ctx: MutationCtx,
  tenantId: Id<"tenants">,
  connectionId: Id<"fathomCloserConnections">,
) {
  const connection = await ctx.db.get("fathomCloserConnections", connectionId);
  if (!connection || connection.tenantId !== tenantId)
    throw rejectRequest("fathom.connection_not_found", "Fathom connection not found.");
  return connection;
}

/** An admin disconnects a closer's Fathom. */
export const disconnectCloser = mutation({
  args: { connectionId: v.id("fathomCloserConnections") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const connection = await adminConnection(ctx, actor.tenantId, args.connectionId);
    await startDisconnect(ctx, connection, { reason: "admin", byUserId: actor.userId });
    log.info("fathom.connection.disconnect_started", {
      tenantId: actor.tenantId,
      connectionId: connection._id,
      reason: "admin",
      actorUserId: actor.userId,
    });
    return null;
  },
});

/**
 * An admin approves the Fathom login a closer's first recording came from.
 * Pinned to the grant and the email the admin saw; refused if either changed,
 * or if the email is someone's Magnus email or another closer's login.
 */
export const approveCandidate = mutation({
  args: {
    connectionId: v.id("fathomCloserConnections"),
    grantId: v.id("fathomGrants"),
    email: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const connection = await adminConnection(ctx, actor.tenantId, args.connectionId);
    const email = normalizeRecorderEmail(args.email);
    const grant = await ctx.db.get("fathomGrants", args.grantId);
    if (
      connection.status !== "active" ||
      connection.currentGrantId !== args.grantId ||
      !grant ||
      grant.tenantId !== actor.tenantId ||
      grant.state !== "active" ||
      grant.provenEmail !== undefined ||
      grant.candidate?.email !== email
    )
      throw rejectRequest(
        "fathom.approval_stale",
        "This login changed since you opened it. Refresh and try again.",
      );
    const blocker = await approvalBlocker(ctx, {
      tenantId: actor.tenantId,
      connectionId: connection._id,
      email,
    });
    if (blocker) throw rejectRequest("fathom.approval_refused", blocker);
    const now = Date.now();
    const approved = { ...grant, provenEmail: email, provenBy: "admin" as const };
    await ctx.db.patch("fathomGrants", grant._id, {
      provenEmail: email,
      provenBy: "admin",
      provenAt: now,
      provenByUserId: actor.userId,
      candidate: undefined,
      ...reopenedHistory(grant, await listingEmails(ctx, approved), now),
    });
    await ctx.db.patch("fathomCloserConnections", connection._id, {
      accountEmail: email,
    });
    await ctx.scheduler.runAfter(0, internal.fathom.closerSync.kickGrant, {
      grantId: grant._id,
    });
    log.info("fathom.account.approved", {
      tenantId: actor.tenantId,
      connectionId: connection._id,
      actorUserId: actor.userId,
    });
    return null;
  },
});

/**
 * An admin imports a closer's last 90 days again, for calls missed or dropped
 * the first time. A new import epoch gives every listed recording a new
 * receipt id; recordings already in Magnus are skipped. Pinned to the grant
 * the admin saw, and refused while an import is still unfinished.
 */
export const importPastRecordings = mutation({
  args: {
    connectionId: v.id("fathomCloserConnections"),
    grantId: v.id("fathomGrants"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const connection = await adminConnection(ctx, actor.tenantId, args.connectionId);
    const grant = await ctx.db.get("fathomGrants", args.grantId);
    if (
      connection.status !== "active" ||
      connection.currentGrantId !== args.grantId ||
      !grant ||
      grant.tenantId !== actor.tenantId ||
      grant.state !== "active"
    )
      throw rejectRequest(
        "fathom.import_stale",
        "This connection changed since you opened it. Refresh and try again.",
      );
    if (grant.history || (await historyInFlight(ctx, grant._id)))
      throw rejectRequest("fathom.import_running", "Past recordings are still importing. Try again when it finishes.");
    const now = Date.now();
    await ctx.db.patch("fathomGrants", grant._id, reopenedHistory(grant, await listingEmails(ctx, grant), now));
    await ctx.scheduler.runAfter(0, internal.fathom.closerSync.kickGrant, { grantId: grant._id });
    log.info("fathom.history.reimport_started", {
      tenantId: actor.tenantId,
      connectionId: connection._id,
      actorUserId: actor.userId,
    });
    return null;
  },
});

/**
 * An admin asks Magnus to look again at a closer's stored recordings that have
 * no meeting: the matcher runs over each, and a recording Fathom had no
 * transcript for is fetched again. Recordings a person decided on are left.
 */
export const findMatchesAgain = mutation({
  args: { connectionId: v.id("fathomCloserConnections") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const connection = await adminConnection(ctx, actor.tenantId, args.connectionId);
    await ctx.scheduler.runAfter(0, internal.fathom.recovery.rematch, {
      tenantId: actor.tenantId,
      userId: connection.userId,
    });
    log.info("fathom.rematch.started", {
      tenantId: actor.tenantId,
      connectionId: connection._id,
      actorUserId: actor.userId,
    });
    return null;
  },
});

const staleLogin = () =>
  rejectRequest("fathom.approval_stale", "This login changed since you opened it. Refresh and try again.");

/**
 * Rejects the waiting login the caller saw, pinned to its grant and email
 * like an approval: a newer login is never rejected by an older screen.
 */
async function clearCandidate(
  ctx: MutationCtx,
  connection: Doc<"fathomCloserConnections">,
  pins: { grantId: Id<"fathomGrants">; email: string },
) {
  if (connection.currentGrantId !== pins.grantId) throw staleLogin();
  const grant = await ctx.db.get("fathomGrants", pins.grantId);
  if (grant?.candidate?.email !== normalizeRecorderEmail(pins.email)) throw staleLogin();
  await ctx.db.patch("fathomGrants", grant._id, {
    candidate: undefined,
    rejectedEmails: withPreviousEmail(grant.rejectedEmails, grant.candidate.email),
  });
}

const candidatePins = { grantId: v.id("fathomGrants"), email: v.string() };

/** The closer says the waiting login isn't theirs. */
export const rejectMyCandidate = mutation({
  args: candidatePins,
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ["closer"]);
    const connection = await connectionForUser(ctx, actor.tenantId, actor.userId);
    if (connection) await clearCandidate(ctx, connection, args);
    return null;
  },
});

/** An admin rejects the waiting login. */
export const rejectCandidate = mutation({
  args: { connectionId: v.id("fathomCloserConnections"), ...candidatePins },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const connection = await adminConnection(ctx, actor.tenantId, args.connectionId);
    await clearCandidate(ctx, connection, args);
    return null;
  },
});

/**
 * An admin clears an approved login that isn't the closer's after all. The
 * closer's Magnus-email recordings keep flowing; the next recording under
 * another login waits for approval again.
 */
export const resetAccount = mutation({
  args: { connectionId: v.id("fathomCloserConnections"), ...candidatePins },
  returns: v.null(),
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const connection = await adminConnection(ctx, actor.tenantId, args.connectionId);
    // Pinned to the grant and login the admin saw, so a newer one is never reset.
    if (connection.currentGrantId !== args.grantId) throw staleLogin();
    const grant = await ctx.db.get("fathomGrants", args.grantId);
    if (grant?.state !== "active" || grant.provenEmail !== normalizeRecorderEmail(args.email))
      throw staleLogin();
    await ctx.db.patch("fathomGrants", grant._id, {
      provenEmail: undefined,
      provenBy: undefined,
      provenAt: undefined,
      provenByUserId: undefined,
      candidate: undefined,
    });
    await ctx.db.patch("fathomCloserConnections", connection._id, {
      accountEmail: undefined,
      previousAccountEmails: withPreviousEmail(
        connection.previousAccountEmails,
        connection.accountEmail,
      ),
    });
    log.info("fathom.account.reset", {
      tenantId: actor.tenantId,
      connectionId: connection._id,
      actorUserId: actor.userId,
    });
    return null;
  },
});
