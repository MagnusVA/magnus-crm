import { ConvexError, v } from "convex/values";
import { env, internalQuery, mutation, query, type QueryCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { requireTenantUser } from "../requireTenantUser";
import { WAITING_FOR_EARLIER_BOOKING } from "../pipeline/holdOrder";
import { PERMISSIONS } from "../lib/permissions";
import {
  calendlyConnected,
  getTenantCalendlyConnectionState,
  updateTenantCalendlyConnection,
  webhookSetupInProgress,
} from "../lib/tenantCalendlyConnection";
import { linkIssue } from "../lib/bookingSetup/coverage";
import {
  getCalvana,
  requireBookingAdmin,
  recordProviderChange,
  selectedProvider,
} from "../lib/bookingProvider";
import { approved, CATALOG_TTL, roster, routeIssue, validateMappings } from "./catalog";
import { mappings, provider, type Mappings, type BookingProvider } from "./schema";
import { eligibleForms, formLinks, portalLabels, uniqueReturnForm } from "./links";
import { listActivePhoneClosers } from "../lib/closerLinkData";
import { portalOptions } from "../linkPortal/portalQueries";
import { sha256Hex } from "../lib/secretBox";
import { calendlyFallbackCheck, calendlyReturnCheck, pendingLinkDeal } from "../lib/taskLinks";
import { invitationCurrent } from "../lib/bookingSlots";
import { approvedRoutes } from "./routeHistory";

function checkVersion(tenant: Doc<"tenants">, version: number) {
  if (version !== (tenant.bookingProviderVersion ?? 0)) {
    throw new ConvexError("Someone changed booking settings. Refresh and try again.");
  }
}

async function calendlyState(ctx: QueryCtx, tenantId: Id<"tenants">) {
  const grant = await getTenantCalendlyConnectionState(ctx, tenantId);
  const connected = calendlyConnected(grant);
  const events = connected
    ? await ctx.db
        .query("eventTypeConfigs")
        .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
        .take(500)
    : [];
  const programs = connected
    ? await ctx.db
        .query("tenantPrograms")
        .withIndex("by_tenantId_and_archivedAt", (q) =>
          q.eq("tenantId", tenantId).eq("archivedAt", undefined),
        )
        .take(500)
    : [];
  const active = new Set(programs.map((p) => p._id));
  const links = events.filter(
    (e) => !e.notSalesCallAt && !linkIssue(e) && !!e.bookingProgramId && active.has(e.bookingProgramId),
  );
  const closers = connected
    ? await ctx.db
        .query("users")
        .withIndex("by_tenantId_and_isActive", (q) => q.eq("tenantId", tenantId).eq("isActive", true))
        .take(1000)
    : [];
  const ready =
    connected &&
    links.length > 0 &&
    closers.some(
      (u) => u.role === "closer" && !u.deletedAt && u.calendlyUserUri && u.invitationStatus !== "pending",
    );
  return { connected, ready, links: links.length, deliveryGapAt: grant?.deliveryGapAt };
}

export const reviewCalendlyGap = mutation({
  args: { detectedAt: v.number() },
  handler: async (ctx, { detectedAt }) => {
    const { tenant } = await requireBookingAdmin(ctx);
    const grant = await getTenantCalendlyConnectionState(ctx, tenant._id);
    if (
      tenant.status !== "active" ||
      grant?.deliveryGapAt !== detectedAt ||
      webhookSetupInProgress(grant) ||
      grant.connectionStatus !== "connected" ||
      !grant.lastWebhookVerifiedAt ||
      grant.lastWebhookVerifiedAt < Math.max(detectedAt, Date.now() - 5 * 60_000)
    ) {
      throw new ConvexError("Verify Calendly and check the latest delivery gap before clearing this notice.");
    }
    await updateTenantCalendlyConnection(ctx, tenant._id, { deliveryGapAt: undefined });
  },
});

function readiness(conn: Doc<"calvanaConnections"> | null, people: Awaited<ReturnType<typeof roster>>) {
  if (!conn?.verifiedAt) return "Connect Calvana and verify its webhook.";
  if (conn.error) return "Check the Calvana key and webhook, then refresh.";
  if (!conn.mappings?.forms.some((f) => f.purpose !== "return")) return "Set up a booking form.";
  if (!approved(conn)) return "Refresh Calvana and confirm the current forms and hosts.";
  for (const route of conn.mappings.forms) {
    const issue = routeIssue(conn.catalog, conn.mappings, people, route);
    if (issue) return issue;
  }
  return null;
}

// The workspace navigation should not subscribe to the full catalog, inbox
// and upcoming calls just to label its sections.
export const navigation = query({
  args: {},
  handler: async (ctx) => {
    const { tenant } = await requireBookingAdmin(ctx);
    return { selected: selectedProvider(tenant), paused: !!tenant.newBookingsPaused };
  },
});

export const status = query({
  args: {},
  handler: async (ctx) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const owner = (await ctx.db.get("users", userId))?.role === "tenant_master";
    const tenantId = tenant._id;
    const [conn, pending, calendly, people, upcoming, held, last, uncertain, sending] = await Promise.all([
      getCalvana(ctx, tenantId),
      ctx.db
        .query("calvanaSetups")
        .withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
        .unique(),
      calendlyState(ctx, tenantId),
      roster(ctx, tenantId),
      ctx.db
        .query("meetings")
        .withIndex("by_tenantId_and_status_and_scheduledAt", (q) =>
          q.eq("tenantId", tenantId).eq("status", "scheduled").gte("scheduledAt", Date.now()),
        )
        .take(501),
      ctx.db
        .query("calvanaReceipts")
        .withIndex("by_tenantId_and_state_and_receivedAt", (q) =>
          q.eq("tenantId", tenantId).eq("state", "held"),
        )
        .take(51),
      ctx.db
        .query("bookingProviderChanges")
        .withIndex("by_tenantId_and_changedAt", (q) => q.eq("tenantId", tenantId))
        .order("desc")
        .first(),
      ctx.db
        .query("bookingCommands")
        .withIndex("by_tenantId_and_state", (q) => q.eq("tenantId", tenantId).eq("state", "uncertain"))
        .take(40),
      ctx.db
        .query("bookingCommands")
        .withIndex("by_tenantId_and_state", (q) => q.eq("tenantId", tenantId).eq("state", "sending"))
        .take(40),
    ]);
    const decisions = conn
      ? await ctx.db
          .query("calvanaObjects")
          .withIndex("by_tenantId_and_cancellationReviewId", (q) =>
            q.eq("tenantId", tenantId).gt("cancellationReviewId", undefined),
          )
          .take(25)
      : [];
    const sample = upcoming.slice(0, 500);
    const calvanaCount = sample.filter((m) => m.bookingProvider === "calvana").length;
    const issue = readiness(conn, people);
    return {
      selected: tenant.status === "active" ? selectedProvider(tenant) : null,
      paused: !!tenant.newBookingsPaused,
      version: tenant.bookingProviderVersion ?? 0,
      configured: !!env.CALVANA_TOKEN_KEY && !!env.CONVEX_SITE_URL,
      pending: !!pending?.endpointId && pending.expiresAt > Date.now(),
      calendly,
      calvana: conn
        ? {
            name: conn.name,
            workspaceId: conn.workspaceId,
            timezone: conn.timezone,
            catalog: conn.catalog,
            mappings: conn.mappings,
            verified: !!conn.verifiedAt,
            needsRefresh: !!conn.error || conn.checkedAt < Date.now() - CATALOG_TTL,
            generation: conn.generation,
            ready: !issue,
            issue,
            checkedAt: conn.checkedAt,
            approvedAt: conn.approvedAt,
            lastScanAt: conn.lastScanAt,
            scanning: conn.scanFrom !== undefined,
            lastSyncAt: conn.lastSyncAt,
            syncError: conn.syncError,
            analytics: !!conn.mappings?.analytics,
            portalForms: conn.mappings && approved(conn)
              ? portalLabels(eligibleForms(conn.catalog, conn.mappings, people))
              : [],
          }
        : null,
      upcoming: {
        calendly: sample.length - calvanaCount,
        calvana: calvanaCount,
        more: upcoming.length > 500,
      },
      requests: [...uncertain, ...sending]
        .filter((r) => r.provider === "calvana")
        .map((r) => ({
          id: r._id,
          at: r.createdAt,
          updatedAt: r.updatedAt,
          operation: r.operation,
          state: r.state,
          start: r.start,
          bookingId: r.providerBookingId,
        })),
      held: held.slice(0, 50).map((r) => ({
        waitingFor: r.waitingFor,
        proposal: r.proposal,
        mayReview: !r.proposal?.requiresOwner || owner,
        id: r._id,
        type: r.type,
        subjectId: r.subjectId,
        reason:
          r.reason === WAITING_FOR_EARLIER_BOOKING
            ? "Waiting for an earlier booking for the same person. This will retry automatically."
            : r.reason,
        receivedAt: r.receivedAt,
      })),
      cancellations: decisions.flatMap((row) =>
        row.meetingId && row.cancellationReviewId
          ? [{ id: row.cancellationReviewId, meetingId: row.meetingId, at: row.lastEventAt }]
          : [],
      ),
      hasMoreHeld: held.length > 50,
      people,
      changedAt: last?.changedAt,
    };
  },
});

export const acknowledgeCancellation = mutation({
  args: { id: v.id("calvanaReceipts") },
  handler: async (ctx, { id }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    const receipt = await ctx.db.get("calvanaReceipts", id);
    const row = await ctx.db
      .query("calvanaObjects")
      .withIndex("by_tenantId_and_cancellationReviewId", (q) =>
        q.eq("tenantId", tenant._id).eq("cancellationReviewId", id),
      )
      .unique();
    if (
      tenant.status !== "active" ||
      receipt?.tenantId !== tenant._id ||
      !row ||
      receipt.subjectId !== row.subjectId ||
      receipt.workspaceId !== row.workspaceId
    ) {
      throw new ConvexError("This cancellation no longer needs review.");
    }
    await ctx.db.patch("calvanaReceipts", id, { reviewedBy: userId, reviewedAt: Date.now() });
    await ctx.db.patch("calvanaObjects", row._id, { cancellationReviewId: undefined });
  },
});

export const saveMappings = mutation({
  args: { expectedVersion: v.number(), checkedAt: v.number(), mappings },
  handler: async (ctx, args) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    checkVersion(tenant, args.expectedVersion);
    const [conn, people] = await Promise.all([getCalvana(ctx, tenant._id), roster(ctx, tenant._id)]);
    if (!conn || !conn.verifiedAt || conn.checkedAt !== args.checkedAt || conn.error) {
      throw new ConvexError("Refresh Calvana before confirming the setup.");
    }
    const setup: Mappings = args.mappings;
    validateMappings(conn.catalog, setup, people);
    const approvedAt = Date.now();
    await ctx.db.patch("calvanaConnections", conn._id, { mappings: setup, approvedAt, approvedBy: userId });
    return recordProviderChange(ctx, tenant, userId, "setup", {
      mappings: setup,
      routes: approvedRoutes(conn, setup),
      resetReports: selectedProvider(tenant) === "calvana" && setup.calendars.some((c) => c.programId === null) &&
        !conn.mappings?.calendars.some((c) => c.programId === null),
    });
  },
});

async function requireReady(ctx: QueryCtx, tenantId: Id<"tenants">, selected: "calendly" | "calvana") {
  if (selected === "calvana") {
    const issue = readiness(await getCalvana(ctx, tenantId), await roster(ctx, tenantId));
    if (issue) throw new ConvexError(issue);
  } else if (!(await calendlyState(ctx, tenantId)).ready) {
    throw new ConvexError("Connect Calendly, link a closer and configure a program link first.");
  } else {
    const grant = await getTenantCalendlyConnectionState(ctx, tenantId);
    if (!grant?.lastWebhookVerifiedAt || grant.lastWebhookVerifiedAt < Date.now() - 5 * 60_000) {
      throw new ConvexError("Verify the Calendly webhook before accepting new bookings.");
    }
  }
}

// Compare what active DM teams can actually copy today. A routing form can
// serve several programs, but cannot replace a link promising a named host.
async function retiringLinks(
  ctx: QueryCtx,
  tenant: Doc<"tenants">,
  target: BookingProvider,
  forms: Awaited<ReturnType<typeof formLinks>>,
) {
  const portal = await ctx.db
    .query("linkPortalConfigs")
    .withIndex("by_tenantId", (q) => q.eq("tenantId", tenant._id))
    .unique();
  if (!portal?.isEnabled) return [];
  const options = await portalOptions(ctx, tenant, true);
  const teams = new Map(options.dmClosers.map((c) => [c.teamId, c.teamDisplayName]));
  const retiring = new Set<string>();
  for (const [teamId, team] of teams) {
    const links = forms.filter((f) => f.purpose !== "return" && f.teamIds.includes(teamId));
    const pages = options.bookablePrograms.filter((p) => p.teamIds.includes(teamId));
    if (target === "calvana") {
      for (const p of pages) {
        if (
          !links.some(
            (f) =>
              f.purpose !== "personal" && f.programs.some((program) => program.id === p.bookingProgramId),
          )
        ) {
          retiring.add(team + " · " + p.bookingProgramName);
        }
      }
      for (const closer of options.phoneClosers) {
        for (const p of options.closerLinkPrograms) {
          if (!links.some((f) => f.hostId === closer.id && f.programId === p.id)) {
            retiring.add(team + " · " + closer.displayName + " · " + p.name);
          }
        }
      }
    } else {
      for (const link of links) {
        if (link.hasDirect) retiring.add(team + " · " + link.name + " · Direct");
        for (const { id, name } of link.programs) {
          const covered =
            link.purpose === "personal"
              ? options.phoneClosers.some((c) => c.id === link.hostId) &&
                options.closerLinkPrograms.some((p) => p.id === id)
              : pages.some((p) => p.bookingProgramId === id);
          if (!covered) retiring.add(team + " · " + link.name + " · " + name);
        }
      }
    }
  }
  return [...retiring].sort();
}

const SWITCH_REVIEW_MS = 5 * 60_000;

// Re-read the same indexed ranges in select, including tasks opened since preview.
async function switchReview(ctx: QueryCtx, tenant: Doc<"tenants">, target: BookingProvider) {
  const tenantId = tenant._id;
  const now = Date.now();
  // A slot can start during confirmation while its move to a later time is queued.
  const checkFrom = target === "calendly" ? now - SWITCH_REVIEW_MS : now;
  const [tasks, appointments, forms, closers] = await Promise.all([
    ctx.db
      .query("followUps")
      .withIndex("by_tenantId_and_status_and_createdAt", (q) =>
        q.eq("tenantId", tenantId).eq("status", "pending"),
      )
      .take(501),
    ctx.db
      .query("meetings")
      .withIndex("by_tenantId_and_status_and_scheduledAt", (q) =>
        q.eq("tenantId", tenantId).eq("status", "scheduled").gte("scheduledAt", checkFrom),
      )
      .take(501),
    formLinks(ctx, tenantId),
    listActivePhoneClosers(ctx, tenantId),
  ]);
  const blocking = new Set<string>();
  const warnings = new Set<string>();
  let pending = 0;
  if (tasks.length > 500 || appointments.length > 500)
    blocking.add(
      "Review the backlog. The switch preview can check up to 500 upcoming calls and 500 open tasks.",
    );
  const byId = new Map(closers.filter((c) => c.invitationStatus !== "pending").map((c) => [c._id, c]));
  const links = tasks.filter((t) => t.type === "scheduling_link");
  const available = target === "calendly" && links.length ? await calendlyReturnCheck(ctx, tenantId) : null;
  const fallback = target === "calvana" && links.length ? await calendlyFallbackCheck(ctx, tenantId) : null;
  for (const t of links) {
    const deal = await pendingLinkDeal(ctx, t);
    const closer = byId.get(t.closerId);
    const missingSource = t.reason === "no_show_follow_up" && !t.sourceMeetingId;
    const canReuseOriginal = target === "calendly" && t.schedulingLinkUrl && !t.calvanaFormId;
    if (!deal || !closer || (missingSource && !canReuseOriginal)) {
      blocking.add("Resolve the pending return link with a missing owner, deal or source call.");
      continue;
    }
    const label = (closer.fullName || closer.email) +
      (deal.firstBookingProgramName ? " · " + deal.firstBookingProgramName : "");
    if (target === "calvana") {
      const form = uniqueReturnForm(forms, deal, t.closerId);
      if (!form || (t.calvanaFormId && t.calvanaFormId !== form.formId)) {
        const saved = fallback?.(t.schedulingLinkUrl, closer);
        const action = saved === "single"
          ? "Copy the tracked link again. Earlier single-use links may need review."
          : saved === "personal" ? "Use the saved Calendly link." : "No link available. Set up a return form to copy again.";
        warnings.add(label + " — " + action);
        continue;
      }
    } else if (
      !closer.calendlyUserUri ||
      !available?.(missingSource && canReuseOriginal ? t.schedulingLinkUrl : closer.personalEventTypeUri)
    ) {
      blocking.add("Set up a return link for " + label + ".");
      continue;
    }
    pending++;
  }
  const retiring = await retiringLinks(ctx, tenant, target, forms);
  // Neither API exposes the other provider's connected conflict calendars.
  // Require a calendar check by the switching admin for the exact live set.
  const otherProvider = appointments.filter((m) => (m.bookingProvider ?? "calendly") !== target);
  for (const meeting of otherProvider) {
    if (!(await invitationCurrent(ctx, meeting))) {
      blocking.add(
        "Wait for pending Calvana updates or resolve the held appointment before checking busy times.",
      );
      break;
    }
  }
  const existing = otherProvider.filter((m) => m.scheduledAt >= now);
  const busy = [
    ...new Set(
      existing.map((m) => {
        const closer = m.assignedCloserId && byId.get(m.assignedCloserId);
        return closer?.fullName || closer?.email || "Unassigned calls";
      }),
    ),
  ].sort();
  const confirmation =
    busy.length || retiring.length
      ? {
          checkedAt: Date.now(),
          key: await sha256Hex(
            JSON.stringify([
              tenant._id,
              tenant.bookingProviderVersion,
              target,
              retiring,
              existing.map((m) => [m._id, m.assignedCloserId, m.scheduledAt, m.durationMinutes]),
            ]),
          ),
        }
      : undefined;
  return { blocking: [...blocking], warnings: [...warnings], retiring, busy, pending, confirmation };
}

export const previewSwitch = query({
  args: { provider },
  handler: async (ctx, args) => {
    const { tenant } = await requireBookingAdmin(ctx);
    if (tenant.status !== "active") throw new ConvexError("Complete provider setup first.");
    return switchReview(ctx, tenant, args.provider);
  },
});

export const select = mutation({
  args: {
    provider,
    expectedVersion: v.number(),
    confirmation: v.optional(v.object({ key: v.string(), checkedAt: v.number() })),
  },
  handler: async (ctx, { provider, expectedVersion, confirmation }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    if (tenant.status !== "active") throw new ConvexError("Complete provider setup first.");
    if (selectedProvider(tenant) === provider) return tenant.bookingProviderVersion ?? 0;
    checkVersion(tenant, expectedVersion);
    await requireReady(ctx, tenant._id, provider);
    const review = await switchReview(ctx, tenant, provider);
    if (review.blocking.length) throw new ConvexError(review.blocking[0]);
    if (
      review.confirmation &&
      (confirmation?.key !== review.confirmation.key ||
        confirmation.checkedAt > Date.now() ||
        confirmation.checkedAt < Date.now() - SWITCH_REVIEW_MS)
    ) {
      throw new ConvexError("Review existing calls and portal links again before switching.");
    }
    return recordProviderChange(ctx, tenant, userId, "switch", { selected: provider });
  },
});

export const pause = mutation({
  args: { paused: v.boolean(), expectedVersion: v.number() },
  handler: async (ctx, { paused, expectedVersion }) => {
    const { tenant, userId } = await requireBookingAdmin(ctx);
    if (tenant.status !== "active") throw new ConvexError("Complete provider setup first.");
    if (paused === !!tenant.newBookingsPaused) return tenant.bookingProviderVersion ?? 0;
    checkVersion(tenant, expectedVersion);
    if (!paused) await requireReady(ctx, tenant._id, selectedProvider(tenant));
    return recordProviderChange(ctx, tenant, userId, "pause", { paused });
  },
});

async function reportConnection(ctx: QueryCtx, tenantId: Id<"tenants">) {
  const tenant = await ctx.db.get("tenants", tenantId);
  if (tenant?.status !== "active") throw new ConvexError("Workspace unavailable.");
  const conn = await getCalvana(ctx, tenant._id);
  return conn?.verifiedAt && conn.mappings?.analytics && !conn.error ? conn : null;
}

// Analytics is an explicit opt-in to the entire provider workspace. No provider
// credentials, answers or prospect details cross this query boundary.
export const analyticsStatus = query({
  args: {},
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, [...PERMISSIONS["reports:view"]]);
    const conn = await reportConnection(ctx, actor.tenantId);
    return conn ? { enabled: true, timezone: conn.timezone } : null;
  },
});
export const reporting = internalQuery({
  args: {},
  handler: async (ctx) => {
    const actor = await requireTenantUser(ctx, [...PERMISSIONS["reports:view"]]);
    return reportConnection(ctx, actor.tenantId);
  },
});
