import { v } from "convex/values";
import { internalQuery } from "../../../_generated/server";
import { getCalvana } from "../../../lib/bookingProvider";
import { approved, roster, routeIssue } from "../../../calvana/catalog";
import { listProgramsForTenant } from "../../../tenantPrograms/shared";
import { buildCoverage } from "../../../bookingSetup/queriesCore";
import { buildSlackInstallationStatus } from "../../../slack/channelsCore";
import { closerConnectionRows } from "../../../fathom/closerConnections";
import { fathomConfigured } from "../../../fathom/config";
import { getTenantBusinessDay } from "../../../lib/tenantBusinessDay";
import {
  resolveSharedCell,
  resolveTeamCell,
  SCHEDULING_MODES,
} from "../../../lib/bookingSetup/coverage";
import {
  portalReadiness,
  isCalendlyBookable,
} from "../../../lib/eventTypeBookability";
import { createLiveReadState, readLiveQueryRows } from "../../../lib/liveQueryBounds";
import { closerRecordingRate } from "../../../fathom/coverage";
import { mcpCallerValidator, requireMcpAdmin } from "../../guard";
import { text, textValidator, fitRows } from "./common";
import { appLink } from "../prepare";

export const setupArea = v.union(
  v.literal("programs"),
  v.literal("event_types"),
  v.literal("coverage"),
  v.literal("slack_channels"),
  v.literal("business_day"),
  v.literal("goals"),
  v.literal("fathom_recorders"),
);
export const setupArgs = { area: setupArea };
const scalar = v.union(v.string(), v.number(), v.boolean(), v.null());
const entryValidator = v.object({
  id: v.string(),
  title: textValidator,
  state: v.string(),
  values: v.record(v.string(), scalar),
  allowedActions: v.array(v.string()),
  openInMagnus: v.string(),
});
type Entry = {
  id: string;
  title: ReturnType<typeof text>;
  state: string;
  values: Record<string, string | number | boolean | null>;
  allowedActions: string[];
  openInMagnus: string;
};
export const run = internalQuery({
  args: { caller: mcpCallerValidator, ...setupArgs },
  returns: v.object({
    area: setupArea,
    items: v.array(entryValidator),
    isPartial: v.boolean(),
    reason: v.union(v.string(), v.null()),
    openInMagnus: v.string(),
  }),
  handler: async (ctx, { caller, area }) => {
    const me = await requireMcpAdmin(ctx, caller);
    let items: Entry[] = [],
      isPartial = false,
      editor = "/workspace/settings";
    const entry = (
      id: string,
      title: string,
      state: string,
      values: Entry["values"],
      path: string,
      by: Parameters<typeof text>[1] = "admin",
      allowedActions = ["magnus_setup"],
    ): Entry => ({
      id,
      title: text(title, by),
      state,
      values,
      allowedActions,
      openInMagnus: appLink(path),
    });
    if (area === "business_day") {
      const day = await getTenantBusinessDay(ctx, me.tenantId);
      items = [
        entry(
          "business_day",
          "Business day",
          "configured",
          { timeZone: day.timeZone, startHour: day.dayStartHour },
          editor,
        ),
      ];
    } else if (area === "programs") {
      editor = "/workspace/booking";
      const programs = await listProgramsForTenant(ctx, me.tenantId);
      items = programs.map((p) =>
        entry(
          p._id,
          p.name,
          p.archivedAt === undefined ? "active" : "archived",
          { currency: p.defaultCurrency ?? null },
          editor,
        ),
      );
      isPartial = programs.length >= 200;
    } else if ((area==="event_types" || area==="coverage") &&
        (await ctx.db.get("tenants",me.tenantId))?.bookingProvider==="calvana") {
      editor=area==="event_types" ? "/workspace/booking/event-types" : "/workspace/booking";
      const conn=await getCalvana(ctx,me.tenantId);
      const mappings=conn?.mappings;
      if (conn && area==="event_types") {
        items=conn.catalog.calendars.map(calendar=>{
          const program=mappings?.calendars.find(c=>c.calendarId===calendar.id)?.programId;
          return entry(calendar.id,calendar.name,!calendar.active?"gone":program !== undefined ? "sorted" : "unsorted",
            {provider:"calvana",programId:program??null,direct:program===null,durationMinutes:calendar.duration,
              hostCount:calendar.hosts.length},editor,"integration");
        });
      } else if (conn && mappings) {
        const people=await roster(ctx,me.tenantId);
        items=mappings.forms.map(route=>{
          const form=conn.catalog.forms.find(f=>f.id===route.formId);
          const ready=approved(conn) && !routeIssue(conn.catalog,mappings,people,route);
          return entry(route.formId,form?.name ?? "Missing form",ready?"ready":"needs_review",
            {provider:"calvana",purpose:route.purpose,shared:route.shared,
              teams:route.teamIds.length,destinations:form?.calendars.length ?? 0},editor,"integration");
        });
      }
    } else if (area === "event_types") {
      editor = "/workspace/booking/event-types";
      const scan = await readLiveQueryRows(
        ctx.db
          .query("eventTypeConfigs")
          .withIndex("by_tenantId", (q) => q.eq("tenantId", me.tenantId)),
        500,
      );
      // Unsorted first, with the same filing inputs as the booking inbox.
      const status = (c: (typeof scan.rows)[number]) =>
        c.notSalesCallAt !== undefined
          ? "not_sales_call"
          : c.bookingProgramId && c.bookingProgramMappingStatus === "mapped"
            ? "sorted"
            : c.programFromLinkAt !== undefined
              ? "closer_link"
              : isCalendlyBookable(c)
              ? "unsorted"
              : "gone";
      items = scan.rows
        .sort(
          (a, b) =>
            Number(status(b) === "unsorted") - Number(status(a) === "unsorted"),
        )
        .map((c) =>
          entry(
            c._id,
            c.displayName,
            status(c),
            {
              readiness: portalReadiness(c),
              programId: c.bookingProgramId ?? null,
              durationMinutes: c.calendlyDurationMinutes ?? null,
              synced: c.calendlySyncStatus ?? null,
            },
            editor,
            "integration",
          ),
        );
      isPartial = scan.capped;
    } else if (area === "coverage") {
      editor = "/workspace/booking";
      const c = await buildCoverage(ctx, me.tenantId);
      isPartial =
        c.programs.length >= 200 ||
        c.teams.length >= 200 ||
        c.eventTypes.length >= 500 ||
        c.teamRoutes.length >= 2000 ||
        c.sharedRoutes.length >= 400;
      const activePrograms = c.programs.filter(
        (p) => p.archivedAt === undefined,
      );
      const eventTypes = new Map(c.eventTypes.map((e) => [String(e._id), e]));
      cells: for (const program of activePrograms) {
        for (const mode of SCHEDULING_MODES) {
          const shared = c.sharedRoutes.find(
            (r) => r.programId === program._id && r.mode === mode,
          );
          const resolved = resolveSharedCell(shared, eventTypes);
          const sharedIssue =
            resolved.kind === "none" ? resolved.reason : resolved.issue;
          const usesShared = c.teams.some((team) => team.isActive && team.usesShared &&
            !c.teamRoutes.some((route) => route.teamId === team._id && route.programId === program._id && route.mode === mode));
          items.push(
            entry(
              `shared:${program._id}:${mode}`,
              program.name,
              usesShared ? (sharedIssue ? "gap" : "configured") : "not_used",
              {
                programId: program._id,
                mode,
                issue: usesShared ? sharedIssue : null,
                eventTypeId:
                  resolved.kind === "none" ? null : resolved.eventTypeConfigId,
              },
              editor,
            ),
          );
          for (const team of c.teams.filter((t) => t.isActive)) {
            const own = c.teamRoutes.find(
              (r) =>
                r.teamId === team._id &&
                r.programId === program._id &&
                r.mode === mode,
            );
            const cell = resolveTeamCell({
              usesShared: team.usesShared,
              ownRoute: own,
              sharedRoute: shared,
              eventTypesById: eventTypes,
            });
            const issue = cell.kind === "none" ? cell.reason : cell.issue;
            items.push(
              entry(
                `${team._id}:${program._id}:${mode}`,
                `${team.displayName}: ${program.name}`,
                issue === "not_offered"
                  ? "not_offered"
                  : issue
                    ? "gap"
                    : "configured",
                {
                  teamId: team._id,
                  programId: program._id,
                  mode,
                  issue,
                  source: cell.kind,
                  eventTypeId:
                    cell.kind === "none" ? null : cell.eventTypeConfigId,
                },
                editor,
              ),
            );
            if (items.length >= 500) {
              isPartial = true;
              break cells;
            }
          }
        }
      }
      items.sort(
        (a, b) => Number(b.state === "gap") - Number(a.state === "gap"),
      );
    } else if (area === "slack_channels") {
      const s = await buildSlackInstallationStatus(ctx, me.tenantId);
      if (s.kind === "connected") {
        for (const [key, id, name, error] of [
          [
            "sales",
            s.notifyChannelId,
            s.notifyChannelName,
            s.notifyChannelError,
          ],
          [
            "stale_reminders",
            s.staleReminderChannelId,
            s.staleReminderChannelName,
            s.staleReminderChannelError,
          ],
          [
            "lead_gen",
            s.leadGenNotifyChannelId,
            s.leadGenNotifyChannelName,
            s.leadGenNotifyChannelError,
          ],
          [
            "booking_reviews",
            s.bookingReviewChannelId,
            s.bookingReviewChannelName,
            s.bookingReviewChannelError,
          ],
          [
            "end_of_day",
            s.eodReportChannelId,
            s.eodReportChannelName,
            s.eodReportChannelError,
          ],
        ] as const)
          items.push(
            entry(
              key,
              name ?? "No channel selected",
              error ? "delivery_error" : id ? "configured" : "not_configured",
              {
                purpose: key,
                channelId: id ?? null,
                installationStatus: s.status,
              },
              editor,
              "integration",
            ),
          );
      } else items = [entry("slack", "Slack", "not_connected", {}, editor)];
    } else if (area === "goals") {
      editor = "/workspace/team/goals";
      const actions = [
        "magnus_setup",
        ...(me.writeFamilies.includes("goals") ? ["magnus_set_goal"] : []),
      ];
      items.push(
        entry(
          "qualifications",
          "Daily qualifications goal",
          me.tenant.slackQualificationDailyTeamQuota === undefined
            ? "not_configured"
            : "configured",
          { value: me.tenant.slackQualificationDailyTeamQuota ?? null },
          editor,
          "admin",
          actions,
        ),
      );
      const teams = await readLiveQueryRows(
        ctx.db
          .query("attributionTeams")
          .withIndex("by_tenantId", (q) => q.eq("tenantId", me.tenantId)),
        200,
      );
      isPartial = teams.capped;
      items.push(
        ...teams.rows
          .filter((t) => t.isActive)
          .map((t) =>
            entry(
              t._id,
              t.displayName,
              t.bookingDailyQuota === undefined
                ? "not_configured"
                : "configured",
              { value: t.bookingDailyQuota ?? null },
              editor,
              "admin",
              actions,
            ),
          ),
      );
    } else {
      editor = "/workspace/settings/fathom";
      const reads = createLiveReadState(ctx);
      const { rows, capped } = await closerConnectionRows(ctx, me.tenantId, reads);
      const configured = fathomConfigured();
      const now = Date.now();
      isPartial = capped || rows.length > 25;
      const stateOf = (connection: (typeof rows)[number]["connection"]) => {
        if (connection?.status !== "active") return connection?.status ?? "not_connected";
        if (connection.candidateBlockedReason) return "approval_blocked";
        if (connection.approvalInvalid) return "approval_no_longer_valid";
        return connection.candidate ? "waiting_for_approval" : "connected";
      };
      // Sort and trim first, so the read budget goes to the rows returned.
      const shown = rows
        .map((row) => ({ ...row, state: stateOf(row.connection) }))
        .sort((a, b) => Number(a.state === "connected") - Number(b.state === "connected"))
        .slice(0, 25);
      items = [];
      for (const { user, connection, state } of shown) {
        // The recording rate Settings shows: held meetings in the last 14
        // completed business days, and how many have the closer's own recording.
        const rate = await closerRecordingRate(ctx, {
          tenantId: me.tenantId,
          userId: user._id,
          connection,
          now,
          state: reads,
        });
        items.push(
          entry(
            user._id,
            user.fullName ?? "Unnamed closer",
            state,
            {
              configured,
              userId: user._id,
              heldMeetings: rate.held,
              recordedMeetings: rate.recorded,
              rateProvisional: rate.provisional,
              ratePartial: rate.partial,
            },
            editor,
          ),
        );
      }
    }
    isPartial ||= items.length > 25;
    const fitted = fitRows(items.slice(0, 25));
    isPartial ||= fitted.capped;
    return {
      area,
      items: fitted.rows,
      isPartial,
      reason: isPartial ? "The setup read reached its limit. Open the editor using openInMagnus for the rest." : null,
      openInMagnus: appLink(editor),
    };
  },
});
