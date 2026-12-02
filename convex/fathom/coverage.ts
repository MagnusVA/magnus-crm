import { v } from "convex/values";
import { addBusinessDays, businessDateForInstant, businessDayStart, calendarDate, type BusinessDaySetting } from "../../lib/businessDay";
import type { Doc, Id } from "../_generated/dataModel";
import { query, type QueryCtx } from "../_generated/server";
import { createLiveReadState, readLiveQueryRows, type LiveReadState } from "../lib/liveQueryBounds";
import { rejectRequest } from "../lib/observability/errors";
import { PERMISSIONS } from "../lib/permissions";
import { getTenantBusinessDay } from "../lib/tenantBusinessDay";
import { requireTenantUser } from "../requireTenantUser";
import { closerConnectionRows, connectionForUser, connectionView, toConnectionView, type ConnectionView } from "./closerConnections";
import { normalizeRecorderEmail } from "./ownership";

const ADMIN_ROLES = [...PERMISSIONS["settings:manage"]];
const MINUTE_MS = 60_000;
const TRACE_MS = 7 * 24 * 60 * MINUTE_MS;
const NEAR_MEETING_MS = 30 * MINUTE_MS;
const MAX_MEETINGS = 200;
const MAX_RECORDINGS = 200;
const MAX_RECEIPTS = 500;

const rateView = v.object({
  held: v.number(),
  recorded: v.number(),
  partial: v.boolean(),
  provisional: v.boolean(),
});

const closerRow = v.object({
  userId: v.id("users"),
  name: v.string(),
  magnusEmail: v.string(),
  connection: v.union(connectionView, v.null()),
  rate: rateView,
  signals: v.object({
    markedInternal7d: v.number(),
    unmatched: v.number(),
    failedReceipts: v.number(),
    noResultLogged: v.number(),
    otherRecorderDrops: v.number(),
  }),
});

const missView = v.object({
  meetingId: v.id("meetings"),
  scheduledAt: v.number(),
  leadName: v.optional(v.string()),
  reason: v.union(
    v.literal("no_recording"),
    v.literal("marked_internal"),
    v.literal("unmatched_recording"),
    v.literal("unknown_older"),
  ),
});

type CloserRow = typeof closerRow.type;
type CloserRead = {
  tenantId: Id<"tenants">;
  userId: Id<"users">;
  connection: ConnectionView | null;
  now: number;
  state: LiveReadState;
};

const dateLabel = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});

async function recordingWindow(ctx: QueryCtx, tenantId: Id<"tenants">, now: number) {
  const day = await getTenantBusinessDay(ctx, tenantId);
  const today = businessDateForInstant(now, day);
  const first = addBusinessDays(today, -14);
  return {
    day,
    start: businessDayStart(first, day),
    end: businessDayStart(today, day),
    label: dateLabel.formatRange(calendarDate(first), calendarDate(addBusinessDays(today, -1))),
  };
}

function provisional(connection: ConnectionView | null, now: number, day: BusinessDaySetting) {
  // An import still running, or paused by Reconnect: recordings may be missing.
  if (connection?.historyImporting || connection?.historyPaused) return true;
  if (connection?.status !== "active") return false;
  if (connection.lastSyncedAt !== undefined && now - connection.lastSyncedAt > 90 * MINUTE_MS)
    return true;
  if (!connection.candidate || connection.candidateBlockedReason || connection.candidate.seenAt > now)
    return false;
  const seenDate = businessDateForInstant(connection.candidate.seenAt, day);
  return now < businessDayStart(addBusinessDays(seenDate, 3), day);
}

/** A per-list cap leaves the shared transaction budget available to other reads. */
async function readCoverageRows<T>(query: AsyncIterable<T>, limit: number, state: LiveReadState) {
  async function* withLookahead() {
    let count = 0;
    for await (const row of query) {
      yield row;
      if (++count > limit) break;
    }
  }
  const result = await readLiveQueryRows(withLookahead(), limit + 1, state);
  return { rows: result.rows.slice(0, limit), capped: result.capped || result.rows.length > limit };
}

function windowMeetings(
  ctx: QueryCtx,
  { tenantId, userId }: CloserRead,
  { start, end }: { start: number; end: number },
  status: "held" | "scheduled",
) {
  return ctx.db
    .query("meetings")
    .withIndex("by_tenantId_and_assignedCloserId_and_status_and_scheduledAt", (q) =>
      q
        .eq("tenantId", tenantId)
        .eq("assignedCloserId", userId)
        .eq("status", status)
        .gte("scheduledAt", start)
        .lt("scheduledAt", end),
    )
    .order("desc");
}

async function scanHeldMeetings(
  ctx: QueryCtx,
  args: CloserRead,
  window: { start: number; end: number },
) {
  const { tenantId, userId, state } = args;
  const held = await readCoverageRows(windowMeetings(ctx, args, window, "held"), MAX_MEETINGS, state);
  let recorded = 0;
  let partial = held.capped;
  const missing: Doc<"meetings">[] = [];
  for (const meeting of held.rows) {
    if (state.capped) break;
    const recordings = await readLiveQueryRows(
      ctx.db.query("callRecordings").withIndex("by_meetingId", (q) => q.eq("meetingId", meeting._id)),
      Infinity,
      state,
    );
    if (recordings.rows.some((r) => r.tenantId === tenantId && r.matchStatus === "matched" && r.recordedByUserId === userId)) {
      recorded++;
    } else if (!recordings.capped) {
      missing.push(meeting);
    }
    partial ||= recordings.capped;
  }
  return { held: held.rows.length, recorded, missing, partial };
}

/** The signed-in closer and the admin table share the same denominator and ownership check. */
export async function closerRecordingRate(ctx: QueryCtx, args: CloserRead): Promise<typeof rateView.type> {
  const window = await recordingWindow(ctx, args.tenantId, args.now);
  const { held, recorded, partial } = await scanHeldMeetings(ctx, args, window);
  return { held, recorded, partial, provisional: provisional(args.connection, args.now, window.day) };
}

async function droppedTraces(ctx: QueryCtx, tenantId: Id<"tenants">, now: number, state: LiveReadState) {
  const dropped = await readCoverageRows(
    ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_tenantId_and_status_and_receivedAt", (q) =>
        q.eq("tenantId", tenantId).eq("status", "dropped").gte("receivedAt", now - TRACE_MS).lte("receivedAt", now),
      )
      .order("desc"),
    MAX_RECEIPTS,
    state,
  );
  const byEmail = new Map<string, Map<string, number | undefined>>();
  for (const receipt of dropped.rows) {
    if (!receipt.droppedRecordedByEmail) continue;
    const email = normalizeRecorderEmail(receipt.droppedRecordedByEmail);
    let traces = byEmail.get(email);
    if (!traces) {
      traces = new Map();
      byEmail.set(email, traces);
    }
    const start = receipt.droppedRecordingStartAt;
    // A webhook and a sync can both leave a trace for the same recording.
    const key = start === undefined
      ? receipt.webhookMessageId
      : `${start}:${receipt.droppedRecordingEndAt ?? ""}`;
    traces.set(key, start);
  }
  return { byEmail, capped: dropped.capped };
}

function closerTraceStarts(
  byEmail: Awaited<ReturnType<typeof droppedTraces>>["byEmail"],
  magnusEmail: string,
  connection: ConnectionView | null,
) {
  const emails = new Set([normalizeRecorderEmail(magnusEmail)]);
  // An approval that stopped counting no longer speaks for this closer.
  if (connection?.accountEmail && !connection.approvalInvalid)
    emails.add(normalizeRecorderEmail(connection.accountEmail));
  return [...emails].flatMap((email) => [...(byEmail.get(email)?.values() ?? [])]);
}

function unmatchedRecordings(ctx: QueryCtx, { tenantId, userId, state }: CloserRead) {
  return readCoverageRows(
    ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_recordedByUserId_and_matchStatus", (q) =>
        q.eq("tenantId", tenantId).eq("recordedByUserId", userId).eq("matchStatus", "unmatched"),
      )
      .order("desc"),
    MAX_RECORDINGS,
    state,
  );
}

export async function closerRecordingMisses(
  ctx: QueryCtx,
  args: CloserRead & { magnusEmail: string },
): Promise<{ misses: (typeof missView.type)[]; capped: boolean }> {
  const { tenantId, now, state, connection, magnusEmail } = args;
  const window = await recordingWindow(ctx, tenantId, now);
  const { missing, partial } = await scanHeldMeetings(ctx, args, window);
  if (missing.length === 0) return { misses: [], capped: partial };
  const unmatched = await unmatchedRecordings(ctx, args);
  const hasRecentMiss = missing.some((m) => m.scheduledAt >= now - TRACE_MS);
  const dropped = hasRecentMiss ? await droppedTraces(ctx, tenantId, now, state) : null;
  const traceStarts = dropped ? closerTraceStarts(dropped.byEmail, magnusEmail, connection) : [];
  return {
    misses: missing.map(({ _id, scheduledAt, leadName }) => {
      const near = (at: number) => Math.abs(at - scheduledAt) <= NEAR_MEETING_MS;
      const recent = scheduledAt >= now - TRACE_MS;
      const markedInternal = recent && traceStarts.some((at) => at !== undefined && near(at));
      const hasUnmatched = unmatched.rows.some((r) => near(r.recordingStartAt));
      return {
        meetingId: _id,
        scheduledAt,
        leadName,
        reason: markedInternal ? "marked_internal" : hasUnmatched ? "unmatched_recording" : recent ? "no_recording" : "unknown_older",
      };
    }),
    capped: partial || unmatched.capped || Boolean(dropped?.capped),
  };
}

async function readSignals(
  ctx: QueryCtx,
  args: CloserRead,
  window: { start: number; end: number },
  markedInternal7d: number,
) {
  const { tenantId, now, state, connection } = args;
  const unmatched = await unmatchedRecordings(ctx, args);
  const grantId = connection?.grantId;
  const failed = grantId
    ? await readCoverageRows(
        ctx.db.query("fathomWebhookEvents").withIndex("by_grantId_and_status_and_nextAttemptAt", (q) =>
          q.eq("grantId", grantId).eq("status", "failed"),
        ),
        MAX_RECEIPTS,
        state,
      )
    : { rows: [], capped: false };
  const scheduled = await readCoverageRows(windowMeetings(ctx, args, window, "scheduled"), MAX_MEETINGS, state);
  return {
    signals: {
      markedInternal7d,
      unmatched: unmatched.rows.length,
      failedReceipts: failed.rows.filter((r) => r.tenantId === tenantId).length,
      noResultLogged: scheduled.rows.filter((m) => m.scheduledAt + m.durationMinutes * MINUTE_MS <= now).length,
      otherRecorderDrops: connection?.otherRecorderDrops ?? 0,
    },
    capped: unmatched.capped || failed.capped || scheduled.capped,
  };
}

/** Under 80% with at least 3 held meetings, once the number is settled. */
export function isLowRecordingRate(rate: typeof rateView.type): boolean {
  return !rate.partial && !rate.provisional && rate.held >= 3 && rate.recorded / rate.held < 0.8;
}

function needsAttention({ connection, rate, signals }: CloserRow): boolean {
  return connection?.status !== "active" ||
    Boolean(connection.candidate) ||
    Boolean(connection.approvalInvalid) ||
    signals.markedInternal7d > 0 ||
    signals.unmatched > 0 ||
    signals.failedReceipts > 0 ||
    signals.noResultLogged > 0 ||
    isLowRecordingRate(rate);
}

export const mine = query({
  args: { now: v.number() },
  returns: v.object({ rate: rateView }),
  handler: async (ctx, { now }) => {
    const { tenantId, userId } = await requireTenantUser(ctx, ["closer"]);
    const row = await connectionForUser(ctx, tenantId, userId);
    const connection = row ? await toConnectionView(ctx, row) : null;
    const rate = await closerRecordingRate(ctx, { tenantId, userId, connection, now, state: createLiveReadState(ctx) });
    return { rate };
  },
});

export const closers = query({
  args: { now: v.number() },
  returns: v.object({
    window: v.object({ start: v.number(), end: v.number(), label: v.string() }),
    rows: v.array(closerRow),
    totals: v.object({
      closers: v.number(),
      connected: v.number(),
      held: v.number(),
      recorded: v.number(),
      needAttention: v.number(),
    }),
    capped: v.boolean(),
  }),
  handler: async (ctx, { now }) => {
    const { tenantId } = await requireTenantUser(ctx, ADMIN_ROLES);
    const state = createLiveReadState(ctx);
    const { start, end, label } = await recordingWindow(ctx, tenantId, now);
    const window = { start, end, label };
    const connections = await closerConnectionRows(ctx, tenantId, state);
    const dropped = connections.rows.length
      ? await droppedTraces(ctx, tenantId, now, state)
      : { byEmail: new Map(), capped: false };
    const totals = { closers: connections.rows.length, connected: 0, held: 0, recorded: 0, needAttention: 0 };
    let capped = connections.capped || dropped.capped;
    const rows: CloserRow[] = [];
    for (const { user, connection } of connections.rows) {
      const args = { tenantId, userId: user._id, connection, now, state };
      const rate = await closerRecordingRate(ctx, args);
      const traces = closerTraceStarts(dropped.byEmail, user.email, connection);
      const read = await readSignals(ctx, args, window, traces.length);
      const row: CloserRow = {
        userId: user._id,
        name: user.fullName ?? user.email,
        magnusEmail: user.email,
        connection,
        rate,
        signals: read.signals,
      };
      rows.push(row);
      totals.held += rate.held;
      totals.recorded += rate.recorded;
      totals.connected += Number(connection?.status === "active");
      totals.needAttention += Number(needsAttention(row));
      capped ||= rate.partial || read.capped;
    }
    return { window, totals, rows, capped };
  },
});

export const misses = query({
  args: { userId: v.id("users"), now: v.number() },
  returns: v.object({ misses: v.array(missView), capped: v.boolean() }),
  handler: async (ctx, { userId, now }) => {
    const { tenantId } = await requireTenantUser(ctx, ADMIN_ROLES);
    const user = await ctx.db.get("users", userId);
    if (!user || user.tenantId !== tenantId || user.role !== "closer") {
      throw rejectRequest("fathom.closer_not_found", "Closer not found.");
    }
    const row = await connectionForUser(ctx, tenantId, userId);
    const connection = row ? await toConnectionView(ctx, row) : null;
    return closerRecordingMisses(ctx, {
      tenantId, userId, connection, now, magnusEmail: user.email, state: createLiveReadState(ctx),
    });
  },
});
