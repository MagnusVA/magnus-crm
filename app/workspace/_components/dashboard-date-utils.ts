import { businessDateForInstant, businessPeriodDate, calendarDate, type BusinessDaySetting } from "@/lib/businessDay";
import type { DashboardRangeInput } from "./dashboard-date-range-filter";

const DAY_MS = 24 * 60 * 60 * 1000;
const BUSINESS_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_DASHBOARD_CUSTOM_DAYS = 120;

/**
 * Dashboard date validation is shared by several workspace surfaces. Most of
 * them retain the conservative 120-day limit, while Operations reports can
 * request a bounded asynchronous snapshot for longer historical ranges.
 */
export type DashboardRangeValidationOptions = {
	/** `null` permits an unbounded calendar range for a snapshot-backed view. */
	maxDays?: number | null;
	minDate?: string;
};

export const OPERATIONS_DASHBOARD_RANGE_VALIDATION: DashboardRangeValidationOptions =
	{ maxDays: null };

export function timestampToBusinessDate(timestamp: number, setting?: BusinessDaySetting) {
  return businessDateForInstant(timestamp, setting);
}
function startOfBusinessIsoWeek(dateKey: string) { return businessPeriodDate(dateKey, "week"); }

/**
 * Converts a dashboard range selection into the inclusive
 * `startDayKey`/`endDayKey` business-day args that the `leadGen/reporting`
 * queries take. Custom ranges already carry business-date strings; presets
 * replicate `deriveOverviewRange` (convex/dashboard/overviewRange.ts):
 * today, Monday of the current ISO week, or the first of the current month,
 * each through the current Honduras business day.
 */
export function dashboardRangeToDayKeys(
	range: DashboardRangeInput,
	now: number = Date.now(),
 setting?: BusinessDaySetting,
): { startDayKey: string; endDayKey: string } {
	if (range.kind === "custom") {
		return {
			startDayKey: range.startBusinessDate,
			endDayKey: range.endBusinessDateInclusive,
		};
	}

	const today = timestampToBusinessDate(now, setting);
	switch (range.preset) {
		case "today":
			return { startDayKey: today, endDayKey: today };
		case "this_week":
			return { startDayKey: startOfBusinessIsoWeek(today), endDayKey: today };
		case "this_month":
			return { startDayKey: `${today.slice(0, 7)}-01`, endDayKey: today };
	}
}

/**
 * Operations dashboards use their reactive readers only for a small current
 * range. Larger selections are materialized by the report-job flow so a
 * client subscription never asks an existing capped reader to scan history.
 */
export function requiresOperationsReportSnapshot(range: DashboardRangeInput, setting?: BusinessDaySetting, now = Date.now()) {
	const { startDayKey, endDayKey } = dashboardRangeToDayKeys(range, now, setting);
	const days = countCalendarDaysInclusive(startDayKey, endDayKey);
	return days === null || days > 7;
}

export function calendarDateToBusinessDate(date: Date) {
	return [
		date.getFullYear(),
		String(date.getMonth() + 1).padStart(2, "0"),
		String(date.getDate()).padStart(2, "0"),
	].join("-");
}

export function businessDateToCalendarDate(dateKey: string) {
	const [year, month, day] = dateKey.split("-").map(Number);
	return new Date(year, month - 1, day);
}

export function countCalendarDaysInclusive(start: string, end: string) {
	if (!BUSINESS_DATE_PATTERN.test(start) || !BUSINESS_DATE_PATTERN.test(end)) {
		return null;
	}

	let startDate: number;
 let endDate: number;
 try { startDate = calendarDate(start).getTime(); endDate = calendarDate(end).getTime(); } catch { return null; }
	return Math.floor((endDate - startDate) / DAY_MS) + 1;
}

export function validateCustomDashboardRange(args: {
	startBusinessDate?: string;
	endBusinessDateInclusive?: string;
}, options: DashboardRangeValidationOptions = {}) {
	if (!args.startBusinessDate || !args.endBusinessDateInclusive) {
		return "Choose a start and end date.";
	}
	if (args.startBusinessDate > args.endBusinessDateInclusive) {
		return "Choose an end date on or after the start date.";
	}

	const days = countCalendarDaysInclusive(
		args.startBusinessDate,
		args.endBusinessDateInclusive,
	);
	if (days === null) return "Choose valid calendar dates.";
	if (options.minDate && args.startBusinessDate < options.minDate) {
		return `Choose a start date on or after ${options.minDate}.`;
	}
	const maxDays =
		options.maxDays === undefined
			? MAX_DASHBOARD_CUSTOM_DAYS
			: options.maxDays;
	if (maxDays !== null && days > maxDays) {
		return `Choose ${maxDays} days or fewer.`;
	}

	return null;
}
