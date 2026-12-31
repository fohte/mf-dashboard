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
import { info, warn } from "../logger.js";
import {
  type CashFlowPeriod,
  ensureCurrentCashFlowView,
  extractCashFlowFromPage,
  moveCashFlowPeriod,
  readDisplayedCashFlowPeriod,
} from "../scrapers/cash-flow-history.js";
import { createGroupScope, NO_GROUP_ID, switchGroup } from "../scrapers/group.js";
import { crawlAndReadPaseliTransactions, type PaseliTransaction } from "./api.js";
import { getPaseliAccountHash, submitPaseliPayment } from "./money-forward.js";
import {
  planPaseliRegistrations,
  selectPendingPaseliPayments,
  verifyPaseliPaymentMappings,
} from "./reconcile.js";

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

async function locatePaymentPeriods(
  page: Page,
  payments: readonly PaseliTransaction[],
  historyRange: Pick<ReturnType<typeof getPaseliHistoryRange>, "from">,
): Promise<Map<string, PeriodPayments>> {
  await page.goto(mfUrls.cashFlow, { waitUntil: "domcontentloaded" });
  await page.locator("#cf-detail-table").waitFor({ state: "visible", timeout: 10000 });
  await ensureCurrentCashFlowView(page);

  const periods = new Map<string, PeriodPayments>();
  const unmatchedDates = new Set(payments.map((payment) => payment.date));
  let period = await readDisplayedCashFlowPeriod(page);
  while (period.periodEnd >= historyRange.from) {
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

    if (unmatchedDates.size === 0) break;
    const previous = await moveCashFlowPeriod(page, "previous");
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

async function readAccountingMonth(page: Page, period: CashFlowPeriod): Promise<PeriodPayments> {
  const summary = await extractCashFlowFromPage(page, period);
  if (summary.month !== period.month) {
    throw new Error("Cash flow month changed while verifying PASELI payment history.");
  }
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
    plans.sort((left, right) => left.period.periodStart.localeCompare(right.period.periodStart));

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
      let activePeriod = await readDisplayedCashFlowPeriod(page);
      while (activePeriod.month !== period.month) {
        if (activePeriod.periodStart > period.periodStart) {
          throw new Error(`Could not open Money Forward accounting month ${period.month}.`);
        }
        const nextPeriod = await moveCashFlowPeriod(page, "next");
        if (!nextPeriod || nextPeriod.periodStart > period.periodStart) {
          throw new Error(`Could not open Money Forward accounting month ${period.month}.`);
        }
        activePeriod = nextPeriod;
      }

      if (plan.registrations.length > 0) {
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

      const refreshed = await readAccountingMonth(page, period);
      const verifiedMappings = verifyPaseliPaymentMappings(
        plan.groups,
        refreshed.items,
        recordedMoneyForwardIds,
        period.month,
      );
      await recordPaseliPaymentMappings(db, verifiedMappings);
    }
  } catch (error) {
    try {
      await groupScope[Symbol.asyncDispose]();
    } catch {
      warn(
        "Could not restore the original Money Forward group selection after PASELI import failed.",
      );
    }
    throw error;
  }

  try {
    await groupScope[Symbol.asyncDispose]();
  } catch {
    throw new Error("Could not restore the original Money Forward group selection.");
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
