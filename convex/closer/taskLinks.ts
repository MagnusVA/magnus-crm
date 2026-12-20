import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { mutation, query, type QueryCtx } from "../_generated/server";
import { requireTenantUser, type TenantUserResult } from "../requireTenantUser";
import { pendingLink } from "../lib/taskLinks";

const followUpId = v.id("followUps");

async function authorizedLink(ctx: QueryCtx, actor: TenantUserResult, id: Id<"followUps">) {
  const task = await ctx.db.get("followUps", id);
  if (
    !task ||
    task.tenantId !== actor.tenantId ||
    (actor.role === "closer" && task.closerId !== actor.userId)
  )
    return null;
  const link = await pendingLink(ctx, task);
  return link ? { task, link } : null;
}

export const preview = query({
  args: { followUpId },
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ["tenant_master", "tenant_admin", "closer"]);
    const result = await authorizedLink(ctx, actor, args.followUpId);
    if (!result) return null;
    const { url, version } = result.link;
    return { url, version };
  },
});

export const copy = mutation({
  args: { followUpId, version: v.number() },
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ["tenant_master", "tenant_admin", "closer"]);
    const result = await authorizedLink(ctx, actor, args.followUpId);
    if (!result || result.link.version !== args.version) {
      throw new ConvexError("The booking link changed or is no longer available. Refresh this task.");
    }
    const { task, link } = result;
    if (link.formId && !task.calvanaFormId) {
      await ctx.db.patch("followUps", task._id, { calvanaFormId: link.formId });
    }
    return link.url;
  },
});
