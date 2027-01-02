import { getJstTodayIsoDate, shiftYearMonthKey } from "@mf-dashboard/date-utils";
import type { Db } from "@mf-dashboard/db";
import { getManualExpenses } from "@mf-dashboard/db/repository/manual-expenses";
import { saveScrapedDataBatch } from "@mf-dashboard/db/repository/save-scraped-data";
import {
  type CashFlowFetchState,
  getCashFlowFetchState,
  hasTransactionsInRange,
} from "@mf-dashboard/db/repository/transactions";
import type { CashFlowSummary, GroupCashFlowPeriodReplacement } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import {
  categorizeCashFlowIfConfigured,
  toGroupCashFlowPeriod,
  type CategoryDecisionRuntime,
} from "./crawler-phases.js";
import {
  CRAWLER_STEPS,
  normalizeCrawlerError,
  type CrawlerProgressReporter,
} from "./crawler-progress.js";
import { getHistoryMaxMonthsFromAnchor, getHistoryMonthFromAnchor } from "./history-months.js";
import { info, phase, warn } from "./logger.js";
import { captureExceptionOnce } from "./observability.js";
import {
  ensureCurrentCashFlowView,
  extractCashFlowFromPage,
  openCashFlowPage,
  readOldestSelectableMonth,
  selectCashFlowMonth,
} from "./scrapers/cash-flow-history.js";
import { NO_GROUP_ID, switchGroup } from "./scrapers/group.js";

// shortcut: three targets in a row that always fail keep the remaining older ones from being tried;
// order the months by past failures if that happens.
const MAX_CONSECUTIVE_FAILURES = 3;

/** Returns the months to fetch, newest first. The two newest months belong to the daily update. */
export function selectBackfillMonths({
  oldestMonth,
  activeAccountingMonth,
  groupIds,
  state,
}: {
  oldestMonth: string;
  activeAccountingMonth: string;
  groupIds: string[];
  state: CashFlowFetchState;
}): string[] {
  const periods = new Map(state.periods.map((period) => [period.month, period]));
  const groupPeriods = new Map(
    state.groupPeriods.map((period) => [`${period.groupId}/${period.month}`, period]),
  );
  const refetchMonths = new Set(state.refetchMonths);
  // A record saved before its period ended lacks the transactions of the remaining days.
  const isIncomplete = (record?: { periodEnd: string; updatedAt: string }) =>
    !record || getJstTodayIsoDate(new Date(record.updatedAt)) <= record.periodEnd;

  const months: string[] = [];
  for (
    let month = shiftYearMonthKey(activeAccountingMonth, -2);
    month >= oldestMonth;
    month = shiftYearMonthKey(month, -1)
  ) {
    const records = [
      periods.get(month),
      ...groupIds.map((groupId) => groupPeriods.get(`${groupId}/${month}`)),
    ];
    if (refetchMonths.has(month) || records.some(isIncomplete)) months.push(month);
  }
  return months;
}

async function readMonth(page: Page, groupId: string, month: string): Promise<CashFlowSummary> {
  await switchGroup(page, groupId);
  await openCashFlowPage(page);
  return extractCashFlowFromPage(page, await selectCashFlowMonth(page, month));
}

/** Saves the no-group and group views of one month together, and returns the saved count. */
async function backfillMonth(
  db: Db,
  page: Page,
  month: string,
  groupIds: string[],
  categoryDecision: CategoryDecisionRuntime | null,
): Promise<number> {
  let cashFlow = await readMonth(page, NO_GROUP_ID, month);
  const { periodStart, periodEnd } = cashFlow;
  const dateRange = periodStart && periodEnd ? { from: periodStart, to: periodEnd } : undefined;
  // A broken page looks the same as a month without transactions.
  if (cashFlow.items.length === 0 && dateRange && (await hasTransactionsInRange(db, dateRange))) {
    throw new Error(`Refused to replace the saved transactions of ${month} with an empty month`);
  }
  if (categoryDecision) {
    cashFlow = await categorizeCashFlowIfConfigured(page, db, cashFlow, categoryDecision);
  }

  const groupCashFlowPeriods: GroupCashFlowPeriodReplacement[] = [];
  let skippedGroupItems = 0;
  for (const groupId of groupIds) {
    const groupCashFlow = await readMonth(page, groupId, month);
    const period = toGroupCashFlowPeriod(groupId, month, groupCashFlow, cashFlow);
    // Saved as empty, the month would count as fetched and never be read again.
    if (groupCashFlow.items.length > 0 && period.items.length === 0) {
      throw new Error(`No group transaction of ${month} is in the no-group view`);
    }
    skippedGroupItems += groupCashFlow.items.length - period.items.length;
    groupCashFlowPeriods.push(period);
  }
  if (skippedGroupItems > 0) {
    warn(`Skipped ${skippedGroupItems} group cash flow items absent from the no-group view`);
  }

  const [savedCount = 0] = await saveScrapedDataBatch(db, {
    groupOnlyData: [],
    historyMonths: [{ month, dateRange, isComplete: cashFlow.isComplete, items: cashFlow.items }],
    groupCashFlowPeriods,
  });
  return savedCount;
}

/**
 * Backfills the months older than the daily update. Fetch and save failures are reported and
 * returned as false instead of thrown; progress reporting errors still propagate.
 */
export async function runCashFlowBackfillPhase(
  db: Db,
  page: Page,
  { activeAccountingMonth, groupIds }: { activeAccountingMonth: string; groupIds: string[] },
  categoryDecision: CategoryDecisionRuntime,
  progress: CrawlerProgressReporter,
): Promise<boolean> {
  phase("Cash Flow Backfill");

  let stepId: string | undefined;
  let lastFailure: unknown;
  function report(message: string, failure: unknown): void {
    lastFailure = failure;
    // Only the first line: the following ones can carry query parameters.
    const reason = (failure instanceof Error ? failure.message : String(failure)).split("\n")[0];
    warn(`${message}: ${reason}`);
    captureExceptionOnce(failure);
  }

  try {
    await switchGroup(page, NO_GROUP_ID);
    await openCashFlowPage(page);
    const oldestMonth = await readOldestSelectableMonth(page);
    const state = await getCashFlowFetchState(db);
    const months = selectBackfillMonths({ oldestMonth, activeAccountingMonth, groupIds, state });
    info(`Cash flow backfill: ${months.length} months to fetch`);

    // Categorizing rewrites Money Forward rows, so months before last January are left untouched.
    const oldestCategorizedMonth = getHistoryMonthFromAnchor(
      activeAccountingMonth,
      getHistoryMaxMonthsFromAnchor(activeAccountingMonth) - 1,
    );
    let consecutiveFailures = 0;

    for (const [index, month] of months.entries()) {
      // A queued expense waits for the run lock, so the remaining months go to the next run.
      if ((await getManualExpenses(db)).some(({ status }) => status === "queued")) {
        info(
          `Cash flow backfill paused for a queued expense: ${months.length - index} months left`,
        );
        break;
      }
      if (stepId) await progress.updateStep(stepId, { month });
      else stepId = await progress.startStep(CRAWLER_STEPS.monthlyCashFlow, { month });

      const remaining = months.length - index - 1;
      try {
        const categorize = month >= oldestCategorizedMonth && state.refetchMonths.includes(month);
        const savedCount = await backfillMonth(
          db,
          page,
          month,
          groupIds,
          categorize ? categoryDecision : null,
        );
        consecutiveFailures = 0;
        info(`Backfilled ${month}: ${savedCount} transactions, ${remaining} months left`);
      } catch (failure) {
        report(`Backfill of ${month} failed, ${remaining} months left`, failure);
        consecutiveFailures += 1;
        if (consecutiveFailures === MAX_CONSECUTIVE_FAILURES) {
          warn(`Cash flow backfill stopped after ${MAX_CONSECUTIVE_FAILURES} consecutive failures`);
          break;
        }
      }
    }

    // Money Forward may remember the selected month, so it is left on the current one. The page is
    // reopened because a failed month can leave it unusable.
    if (stepId) {
      await openCashFlowPage(page);
      await ensureCurrentCashFlowView(page);
    }
  } catch (failure) {
    report("Cash flow backfill failed", failure);
  }

  if (stepId) {
    if (lastFailure === undefined) await progress.completeStep(stepId);
    else {
      await progress.warnStep(
        stepId,
        normalizeCrawlerError(lastFailure, "monthly_cash_flow_failed"),
      );
    }
  }
  return lastFailure === undefined;
}
