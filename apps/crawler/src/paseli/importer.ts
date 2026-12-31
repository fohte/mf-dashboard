import { getJstYearMonthKey } from "@mf-dashboard/date-utils";
import { getDb } from "@mf-dashboard/db";
import {
  getPaseliPaymentMappings,
  recordPaseliPaymentMappings,
} from "@mf-dashboard/db/repository/paseli-payments";
import { registerCashFlowRefetchMonth } from "@mf-dashboard/db/repository/transactions";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Page } from "playwright";
import { getHistoryMaxMonthsFromAnchor, getHistoryMonthFromAnchor } from "../history-months.js";
import { info } from "../logger.js";
import {
  ensureCurrentCashFlowView,
  extractCashFlowFromPage,
  parseCashFlowMonthCsvHref,
  parseCashFlowMonthHeader,
  resolveCashFlowPeriod,
  waitForCashFlowFetchApplied,
} from "../scrapers/cash-flow-history.js";
import { createGroupScope, NO_GROUP_ID, switchGroup } from "../scrapers/group.js";
import { crawlAndReadPaseliTransactions, type PaseliTransaction } from "./api.js";
import { getPaseliAccountHash, submitPaseliPayment } from "./money-forward.js";
import {
  planPaseliRegistrations,
  selectPendingPaseliPayments,
  verifyPaseliPaymentMappings,
} from "./reconcile.js";

interface CashFlowPeriod {
  month: string;
  periodStart: string;
  periodEnd: string;
}

interface PeriodPayments extends CashFlowPeriod {
  payments: PaseliTransaction[];
  items: Awaited<ReturnType<typeof extractCashFlowFromPage>>["items"];
}

export function getPaseliHistoryRange(anchor = new Date()): { from: string; months: number } {
  const anchorMonth = getJstYearMonthKey(anchor);
  const months = getHistoryMaxMonthsFromAnchor(anchorMonth);
  const oldestMonth = getHistoryMonthFromAnchor(anchorMonth, months - 1);
  return { from: `${oldestMonth}-01`, months };
}

async function readDisplayedCashFlowPeriod(page: Page): Promise<CashFlowPeriod> {
  const header = page.locator(".fc-header-title h2").first();
  const csvLink = page.locator("a[href*='/cf/csv']").first();
  const [headerText, csvHref] = await Promise.all([
    header
      .count()
      .then((count) =>
        count > 0 ? header.textContent({ timeout: 1000 }).catch(() => null) : null,
      ),
    csvLink
      .count()
      .then((count) =>
        count > 0 ? csvLink.getAttribute("href", { timeout: 1000 }).catch(() => null) : null,
      ),
  ]);
  const month = parseCashFlowMonthCsvHref(csvHref) ?? parseCashFlowMonthHeader(headerText);
  if (!month) throw new Error("Could not determine the displayed cash flow month.");
  return { month, ...resolveCashFlowPeriod(headerText, month) };
}

async function previousCashFlowPeriod(
  page: Page,
  currentMonth: string,
): Promise<CashFlowPeriod | null> {
  const previousButton = page.locator("button.fc-button-prev, span.fc-button-prev").first();
  await waitForCashFlowFetchApplied(page, async () => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (candidate) => candidate.url().includes("/cf/fetch") && candidate.status() === 200,
      ),
      previousButton.click(),
    ]);
    const failure = await response.finished();
    if (failure) throw new Error("Cash flow month request failed.");
  });

  const nextPeriod = await readDisplayedCashFlowPeriod(page);
  return nextPeriod.month === currentMonth ? null : nextPeriod;
}

async function locatePaymentPeriods(
  page: Page,
  payments: readonly PaseliTransaction[],
  historyRange: { from: string; months: number },
): Promise<Map<string, PeriodPayments>> {
  await page.goto(mfUrls.cashFlow, { waitUntil: "domcontentloaded" });
  await page.locator("#cf-detail-table").waitFor({ state: "visible", timeout: 10000 });
  await ensureCurrentCashFlowView(page);

  const periods = new Map<string, PeriodPayments>();
  const unmatchedDates = new Set(payments.map((payment) => payment.date));
  let period = await readDisplayedCashFlowPeriod(page);
  for (let index = 0; index < historyRange.months; index++) {
    const periodPayments = payments.filter(
      (payment) => payment.date >= period.periodStart && payment.date <= period.periodEnd,
    );
    if (periodPayments.length > 0) {
      const summary = await extractCashFlowFromPage(page, period);
      if (summary.month !== period.month) {
        throw new Error("Cash flow month changed while reading PASELI payment history.");
      }
      periods.set(period.month, { ...period, payments: periodPayments, items: summary.items });
      for (const payment of periodPayments) unmatchedDates.delete(payment.date);
    }

    if (unmatchedDates.size === 0) return periods;
    if (period.periodEnd < historyRange.from) break;
    if (index === historyRange.months - 1) break;
    const previous = await previousCashFlowPeriod(page, period.month);
    if (!previous) break;
    period = previous;
  }

  if (unmatchedDates.size > 0) {
    throw new Error(
      "Could not map all PASELI payments to available Money Forward accounting months.",
    );
  }
  return periods;
}

async function openAccountingMonth(
  page: Page,
  month: string,
  monthsToRead: number,
): Promise<CashFlowPeriod> {
  await page.goto(mfUrls.cashFlow, { waitUntil: "domcontentloaded" });
  await page.locator("#cf-detail-table").waitFor({ state: "visible", timeout: 10000 });
  await ensureCurrentCashFlowView(page);

  let period = await readDisplayedCashFlowPeriod(page);
  for (let index = 0; period.month !== month && index < monthsToRead; index++) {
    const previous = await previousCashFlowPeriod(page, period.month);
    if (!previous) break;
    period = previous;
  }
  if (period.month !== month) {
    throw new Error(`Could not open Money Forward accounting month ${month}.`);
  }
  return period;
}

async function readAccountingMonth(
  page: Page,
  month: string,
  monthsToRead: number,
): Promise<PeriodPayments> {
  const period = await openAccountingMonth(page, month, monthsToRead);
  const summary = await extractCashFlowFromPage(page, period);
  return { ...period, payments: [], items: summary.items };
}

async function delayBetweenPayments(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

async function importIntoMoneyForward(
  page: Page,
  payments: readonly PaseliTransaction[],
  historyRange: { from: string; months: number },
): Promise<void> {
  const db = getDb();
  const mappings = await getPaseliPaymentMappings(db);
  const registeredIds = new Set(mappings.map((mapping) => mapping.crawlersTransactionId));
  const recordedMoneyForwardIds = new Set(
    mappings.map((mapping) => mapping.moneyForwardTransactionId),
  );
  const pendingPayments = selectPendingPaseliPayments(payments, registeredIds, historyRange.from);
  if (pendingPayments.length === 0) return;

  info(`Reconciling ${pendingPayments.length} unregistered PASELI payment(s).`);
  const groupScope = await createGroupScope(page);
  try {
    await switchGroup(page, NO_GROUP_ID);
    const periodPayments = await locatePaymentPeriods(page, pendingPayments, historyRange);
    const plans = [...periodPayments.values()].map((period) => ({
      period,
      plan: planPaseliRegistrations(period.payments, period.items, recordedMoneyForwardIds),
    }));
    if (plans.some(({ plan }) => plan.hasExcessMatches)) {
      throw new Error("PASELI payment count verification failed before registration.");
    }

    const monthsToRefetch = plans
      .filter(({ plan }) => plan.registrations.length > 0)
      .map(({ period }) => period.month);
    let paseliAccountHash: string | null = null;
    if (monthsToRefetch.length > 0) {
      paseliAccountHash = await getPaseliAccountHash(page);
      for (const month of monthsToRefetch) {
        await registerCashFlowRefetchMonth(db, month);
      }
    }

    let hasSubmittedPayment = false;
    for (const { period, plan } of plans) {
      if (plan.registrations.length > 0) {
        const activePeriod = await openAccountingMonth(page, period.month, historyRange.months);
        if (
          activePeriod.periodStart !== period.periodStart ||
          activePeriod.periodEnd !== period.periodEnd
        ) {
          throw new Error(
            `Money Forward accounting month ${period.month} changed during PASELI import.`,
          );
        }

        for (const payment of plan.registrations) {
          if (hasSubmittedPayment) await delayBetweenPayments();
          await submitPaseliPayment(page, payment, paseliAccountHash ?? "");
          hasSubmittedPayment = true;
        }
      }

      const refreshed = await readAccountingMonth(page, period.month, historyRange.months);
      const verifiedMappings = verifyPaseliPaymentMappings(
        plan.groups,
        refreshed.items,
        recordedMoneyForwardIds,
        period.month,
      );
      await recordPaseliPaymentMappings(db, verifiedMappings);
    }
  } finally {
    await groupScope[Symbol.asyncDispose]();
  }
}

export async function runPaseliPaymentImport(
  page: Page,
  apiUrl: string | null | undefined = process.env.CRAWLERS_API_URL,
): Promise<void> {
  const configuredApiUrl = apiUrl?.trim();
  if (!configuredApiUrl) return;

  const historyRange = getPaseliHistoryRange();
  const crawlResult = await crawlAndReadPaseliTransactions(configuredApiUrl, historyRange.from);
  if (crawlResult.status === "disabled") {
    info("PASELI crawler is disabled; skipped payment import.");
    return;
  }
  await importIntoMoneyForward(page, crawlResult.transactions, historyRange);
}
