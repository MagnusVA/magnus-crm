import { v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { mutation, query } from "../_generated/server";
import { normalizeEmail } from "../lib/normalization";
import { rejectRequest } from "../lib/observability/errors";
import { log } from "../lib/observability/log";
import { PERMISSIONS } from "../lib/permissions";
import { requireTenantUser } from "../requireTenantUser";
import { ruleOn } from "./rules";
import { nonSalesEntry } from "./validators";

/**
 * The never-a-sales-call list: contacts an admin typed whose calls are never
 * sales calls, by email or by their exact Zoom label. It starts empty and
 * only an admin adds to it; nothing is inferred from repetition. The rule
 * that reads it lives in `evidence.ts` (`listedOnly`) behind the
 * `nonSalesList` switch.
 */
export type NonSalesEntry = Infer<typeof nonSalesEntry>;

export const MAX_NON_SALES_ENTRIES = 100;
export const MIN_LABEL_LENGTH = 3;
// Keeps the tenant row small; a Zoom label is a display name.
export const MAX_LABEL_LENGTH = 200;

const ADMIN_ROLES = [...PERMISSIONS["settings:manage"]];

const listResult = v.object({
  entries: v.array(nonSalesEntry),
  revision: v.number(),
  // Whether the rule that reads the list is switched on for this workspace.
  inUse: v.boolean(),
});

/** A tenant's entries, for the rule to read. Empty when nobody has saved a list. */
export function nonSalesEntries(tenant: Doc<"tenants"> | null): NonSalesEntry[] {
  return tenant?.fathomNonSales?.entries ?? [];
}

/** Trimmed, inner whitespace collapsed to one space. Compared case-insensitively. */
export const normalizeLabel = (raw: string) => raw.trim().replace(/\s+/g, " ");

/**
 * Normalizes each entry and drops duplicates, keeping the first. Throws the
 * caller's error for an invalid email, an empty or short label, or a list
 * over the limit.
 */
export function normalizeNonSalesEntries(entries: readonly NonSalesEntry[]): NonSalesEntry[] {
  const seen = new Set<string>();
  const out: NonSalesEntry[] = [];
  for (const entry of entries) {
    let value: string;
    if (entry.kind === "email") {
      const email = normalizeEmail(entry.value);
      if (!email)
        throw rejectRequest("fathom.non_sales_invalid_email", "One of the emails isn't a valid email address.");
      value = email;
    } else {
      value = normalizeLabel(entry.value);
      if (value === "") throw rejectRequest("fathom.non_sales_empty_label", "A Zoom name can't be empty.");
      if (value.length < MIN_LABEL_LENGTH)
        throw rejectRequest(
          "fathom.non_sales_short_label",
          `A Zoom name needs at least ${MIN_LABEL_LENGTH} characters.`,
        );
      if (value.length > MAX_LABEL_LENGTH)
        throw rejectRequest(
          "fathom.non_sales_long_label",
          `A Zoom name can have at most ${MAX_LABEL_LENGTH} characters.`,
        );
    }
    const key = `${entry.kind}:${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: entry.kind, value });
  }
  if (out.length > MAX_NON_SALES_ENTRIES)
    throw rejectRequest(
      "fathom.non_sales_too_many",
      `The list can hold at most ${MAX_NON_SALES_ENTRIES} contacts.`,
    );
  return out;
}

/** The list and its revision, which the editor sends back when it saves. Admins only. */
export const list = query({
  args: {},
  returns: listResult,
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const tenant = await ctx.db.get("tenants", actor.tenantId);
    return {
      entries: nonSalesEntries(tenant),
      revision: tenant?.fathomNonSales?.revision ?? 0,
      inUse: ruleOn(tenant, "nonSalesList"),
    };
  },
});

/**
 * Replaces the list. `expectedRevision` is the revision the editor loaded;
 * a save made from an older one is refused so a second admin's change isn't
 * lost. Every save moves the revision on by one.
 */
export const save = mutation({
  args: {
    entries: v.array(nonSalesEntry),
    expectedRevision: v.number(),
  },
  returns: listResult,
  handler: async (ctx, args) => {
    const actor = await requireTenantUser(ctx, ADMIN_ROLES);
    const tenant = await ctx.db.get("tenants", actor.tenantId);
    if (!tenant) throw rejectRequest("fathom.non_sales_no_tenant", "This workspace wasn't found.");
    const current = tenant.fathomNonSales?.revision ?? 0;
    if (args.expectedRevision !== current)
      throw rejectRequest(
        "fathom.non_sales_changed",
        "Someone else changed this list. Check what it says now and try again.",
        { tenantId: tenant._id },
      );
    const entries = normalizeNonSalesEntries(args.entries);
    const revision = current + 1;
    await ctx.db.patch("tenants", tenant._id, {
      fathomNonSales: { entries, revision, changedAt: Date.now(), changedByUserId: actor.userId },
    });
    // Counts only: the entries are people's emails and names.
    log.info("fathom.non_sales.saved", { tenantId: tenant._id, revision, count: entries.length });
    return { entries, revision, inUse: ruleOn(tenant, "nonSalesList") };
  },
});
