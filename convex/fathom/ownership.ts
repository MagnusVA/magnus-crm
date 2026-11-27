import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

/**
 * Who owns recordings made under a Fathom email. One rule, used at admin
 * approval, at the automatic proof, at classification and again at commit:
 *
 * 1. If an active user in the tenant has that Magnus email, only that user
 *    can own recordings under it. Two active users with it: nobody does.
 * 2. Otherwise it's the closer whose current grant an admin approved it for.
 *
 * It always reads users' live Magnus email, never a stored copy, so a profile
 * change takes effect at once.
 */
export function normalizeRecorderEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export type MagnusOwner =
  | { kind: "user"; user: Doc<"users"> }
  | { kind: "ambiguous" }
  | { kind: "none" };

// Old, deactivated profiles can share an email with the active one; past
// this many rows the answer is unsure, so nobody owns it.
const OWNER_SCAN_CAP = 50;

export async function magnusOwnerOf(
  ctx: QueryCtx | MutationCtx,
  tenantId: Id<"tenants">,
  email: string,
): Promise<MagnusOwner> {
  const normalized = normalizeRecorderEmail(email);
  if (!normalized) return { kind: "none" };
  let owner: Doc<"users"> | undefined;
  let scanned = 0;
  for await (const user of ctx.db
    .query("users")
    .withIndex("by_tenantId_and_email", (q) =>
      q.eq("tenantId", tenantId).eq("email", normalized),
    )) {
    if (scanned++ === OWNER_SCAN_CAP) return { kind: "ambiguous" };
    if (!user.isActive) continue;
    if (owner) return { kind: "ambiguous" };
    owner = user;
  }
  return owner ? { kind: "user", user: owner } : { kind: "none" };
}

export type RecorderVerdict =
  /** The grant's closer recorded it. */
  | "own"
  /** Another user's Magnus email, or another closer's approved login. */
  | "other"
  /** Nobody's: no Magnus user, not approved for this grant. */
  | "unknown"
  /** More than one active user has this Magnus email; fail closed. */
  | "ambiguous";

/** Whether the grant's closer owns a recording made under `email`. */
export async function recorderVerdict(
  ctx: QueryCtx | MutationCtx,
  grant: Pick<Doc<"fathomGrants">, "tenantId" | "userId" | "provenEmail" | "provenBy">,
  email: string,
): Promise<RecorderVerdict> {
  const normalized = normalizeRecorderEmail(email);
  const owner = await magnusOwnerOf(ctx, grant.tenantId, normalized);
  if (owner.kind === "ambiguous") return "ambiguous";
  if (owner.kind === "user")
    return owner.user._id === grant.userId ? "own" : "other";
  // The index matches stored emails exactly, and some are stored with capitals.
  const closer = await ctx.db.get("users", grant.userId);
  if (closer?.isActive && normalizeRecorderEmail(closer.email) === normalized) return "own";
  if (grant.provenBy === "admin" && grant.provenEmail === normalized) return "own";
  return "unknown";
}

/**
 * Why an admin can't approve `email` for this closer, or null if they can:
 * it's someone's Magnus email, or another connection's current grant already
 * proved it.
 */
export async function approvalBlocker(
  ctx: QueryCtx | MutationCtx,
  args: {
    tenantId: Id<"tenants">;
    connectionId: Id<"fathomCloserConnections">;
    email: string;
  },
): Promise<string | null> {
  const email = normalizeRecorderEmail(args.email);
  const owner = await magnusOwnerOf(ctx, args.tenantId, email);
  if (owner.kind === "ambiguous")
    return "More than one active user has this email in Magnus.";
  if (owner.kind === "user")
    return `This is ${owner.user.fullName ?? "another user"}'s Magnus email.`;
  const holders = await ctx.db
    .query("fathomGrants")
    .withIndex("by_tenantId_and_provenEmail", (q) =>
      q.eq("tenantId", args.tenantId).eq("provenEmail", email),
    )
    .take(20);
  for (const grant of holders) {
    if (grant.connectionId === args.connectionId || grant.state !== "active") continue;
    const connection = await ctx.db.get("fathomCloserConnections", grant.connectionId);
    if (
      connection &&
      connection.currentGrantId === grant._id &&
      connection.status !== "disconnected"
    ) {
      const user = await ctx.db.get("users", connection.userId);
      return `This login is already approved for ${user?.fullName ?? "another closer"}.`;
    }
  }
  return null;
}

/** The recorder emails a grant's listings ask Fathom for. */
export async function listingEmails(
  ctx: QueryCtx | MutationCtx,
  grant: Pick<Doc<"fathomGrants">, "tenantId" | "userId" | "provenEmail" | "provenBy">,
): Promise<string[]> {
  const user = await ctx.db.get("users", grant.userId);
  const emails = new Set<string>();
  if (user?.email) emails.add(normalizeRecorderEmail(user.email));
  if (
    grant.provenBy === "admin" &&
    grant.provenEmail &&
    (await recorderVerdict(ctx, grant, grant.provenEmail)) === "own"
  )
    emails.add(grant.provenEmail);
  return [...emails];
}
