import {
  addDaysToIsoDateKey,
  getJstTodayIsoDate,
  getJstYearMonthKey,
} from "@mf-dashboard/date-utils";
import { generateMonthRange } from "./utils";

/** Whether a calendar month's transactions were fetched for the selected view. */
export type CashFlowCoverage = "none" | "partial" | "complete";

export interface MonthCoverage {
  month: string;
  coverage: CashFlowCoverage;
}

/**
 * @param fetchedPeriods merged periods, because accounting periods can split a calendar month
 */
export function classifyMonthCoverage(
  month: string,
  fetchedPeriods: Array<{ periodStart: string; periodEnd: string }>,
  hasTransactions: boolean,
  today: string = getJstTodayIsoDate(),
): CashFlowCoverage {
  const firstDay = `${month}-01`;
  // Only compared as a string, so the day does not have to exist.
  const lastDay = `${month}-31`;
  const requiredEnd = today.startsWith(month) ? today : lastDay;

  const isComplete = fetchedPeriods.some(
    (period) =>
      period.periodStart <= firstDay && addDaysToIsoDateKey(period.periodEnd, 1) > requiredEnd,
  );
  if (isComplete) return "complete";

  const overlaps = fetchedPeriods.some(
    (period) => period.periodStart <= lastDay && period.periodEnd >= firstDay,
  );
  return overlaps || hasTransactions ? "partial" : "none";
}

/** January to December of the year, oldest first, without future months. */
export function listMonthsOfYear(year: number | string): string[] {
  const end = [`${year}-12`, getJstYearMonthKey()].sort()[0]!;
  return generateMonthRange(`${year}-01`, end).reverse();
}
