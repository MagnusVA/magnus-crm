import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

/**
 * The grant, its connection and its closer, only while all of them still
 * count: the grant is active and current, the connection is active, the user
 * is an active closer and the workspace isn't suspended. Intake, sync
 * checkpoints and commits all stop at this fence.
 */
export async function liveGrant(ctx: QueryCtx | MutationCtx, grantId: Id<"fathomGrants">) {
  const grant = await ctx.db.get("fathomGrants", grantId);
  if (!grant || grant.state !== "active") return null;
  const connection = await ctx.db.get("fathomCloserConnections", grant.connectionId);
  if (!connection || connection.currentGrantId !== grant._id || connection.status !== "active")
    return null;
  const user = await ctx.db.get("users", grant.userId);
  if (!user?.isActive || user.tenantId !== grant.tenantId || user.role !== "closer") return null;
  const tenant = await ctx.db.get("tenants", grant.tenantId);
  if (!tenant || tenant.status === "suspended") return null;
  return { grant, connection, user };
}

/**
 * How far back a history import reads, on connect, after an approval and when
 * an admin asks again: as long as a transcript is kept.
 */
export const HISTORY_DAYS = 90;
export const historyWindowStart = (now: number) => now - HISTORY_DAYS * 86_400_000;

const MAX_PREVIOUS_EMAILS = 5;

/** Adds a login to the display-only history of a connection's past logins. */
export function withPreviousEmail(list: string[] | undefined, email: string | undefined) {
  const previous = (list ?? []).filter((e) => e !== email);
  return email ? [email, ...previous].slice(0, MAX_PREVIOUS_EMAILS) : previous;
}

/**
 * Retires a grant: it stops counting at once (commit and intake check the
 * connection's current grant and the grant's state), and the cleanup action
 * deletes its webhook with its own tokens, then erases them. Nothing in this
 * change calls Fathom's revoke endpoint.
 */
export async function retireGrant(
  ctx: MutationCtx,
  grantId: Id<"fathomGrants">,
  finish?: { connectionId: Id<"fathomCloserConnections">; revision: number },
): Promise<void> {
  const grant = await ctx.db.get("fathomGrants", grantId);
  if (!grant) return;
  if (grant.state === "active")
    await ctx.db.patch("fathomGrants", grant._id, {
      state: "retired",
      retiredAt: Date.now(),
      cleanupDueAt: Date.now(),
      cleanupAttempts: 0,
      live: undefined,
      history: undefined,
    });
  await ctx.scheduler.runAfter(0, internal.fathom.closerSync.cleanupGrant, {
    grantId: grant._id,
    ...(finish ? { finishConnectionId: finish.connectionId, finishRevision: finish.revision } : {}),
  });
}

export type DisconnectReason = NonNullable<Doc<"fathomCloserConnections">["disconnectReason"]>;

/**
 * Step one of a disconnect: fence the connection (status and revision) so
 * intake, sync and commit stop at once, then retire its grant. The cleanup
 * action finishes it, and only if the revision is still the one set here.
 */
export async function startDisconnect(
  ctx: MutationCtx,
  connection: Doc<"fathomCloserConnections">,
  args: { reason: DisconnectReason; byUserId?: Id<"users"> },
): Promise<void> {
  if (connection.status === "disconnecting") return;
  if (connection.status === "disconnected") {
    // Nothing to retire, but a sign-in started before this must not finish.
    await ctx.db.patch("fathomCloserConnections", connection._id, {
      revision: connection.revision + 1,
    });
    return;
  }
  const revision = connection.revision + 1;
  await ctx.db.patch("fathomCloserConnections", connection._id, {
    status: "disconnecting",
    revision,
    statusChangedAt: Date.now(),
    disconnectReason: args.reason,
    disconnectedByUserId: args.byUserId,
    previousAccountEmails: withPreviousEmail(
      connection.previousAccountEmails,
      connection.accountEmail,
    ),
    accountEmail: undefined,
  });
  if (connection.currentGrantId)
    await retireGrant(ctx, connection.currentGrantId, {
      connectionId: connection._id,
      revision,
    });
  else
    await ctx.db.patch("fathomCloserConnections", connection._id, {
      status: "disconnected",
      disconnectedAt: Date.now(),
    });
}

/**
 * Starts the disconnect for a user who is no longer an active closer, from
 * the mutation that removed their access. The sweep catches anything missed.
 */
export async function disconnectFathomIfNotCloser(
  ctx: MutationCtx,
  userId: Id<"users">,
): Promise<void> {
  const user = await ctx.db.get("users", userId);
  if (!user || (user.isActive && user.role === "closer")) return;
  const connection = await ctx.db
    .query("fathomCloserConnections")
    .withIndex("by_tenantId_and_userId", (q) =>
      q.eq("tenantId", user.tenantId).eq("userId", userId),
    )
    .unique();
  if (connection)
    await startDisconnect(ctx, connection, {
      reason: user.isActive ? "role_changed" : "deactivated",
    });
}

/** Reopens a grant's history import for its listing emails, up to now. */
export function reopenedHistory(
  grant: Doc<"fathomGrants">,
  emails: string[],
  now: number,
): Pick<Doc<"fathomGrants">, "history" | "historyEpoch" | "historyDoneAt"> {
  const epoch = grant.historyEpoch + 1;
  return {
    historyEpoch: epoch,
    historyDoneAt: undefined,
    history: { fromMs: historyWindowStart(now), toMs: now, emails, epoch, startedAt: now },
  };
}
