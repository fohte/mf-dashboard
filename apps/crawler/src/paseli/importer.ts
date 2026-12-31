import { getJstYearMonthKey } from "@mf-dashboard/date-utils";
import { getDb } from "@mf-dashboard/db";
import {
  confirmPaseliPaymentMapping,
  getPaseliPaymentMappings,
  recordPaseliPaymentMappings,
} from "@mf-dashboard/db/repository/paseli-payments";
import { registerCashFlowRefetchMonth } from "@mf-dashboard/db/repository/transactions";
import type { CashFlowItem } from "@mf-dashboard/db/types";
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
  findNewPaseliPaymentRow,
  planPaseliRegistrations,
  selectPendingPaseliPayments,
} from "./reconcile.js";

interface PeriodPayments extends CashFlowPeriod {
  payments: PaseliTransaction[];
  items: CashFlowItem[];
}

interface PeriodPlan {
  period: PeriodPayments;
  pendingMappings: ReturnType<typeof planPaseliRegistrations>["mappings"];
  unresolvedPending: PaseliTransaction[];
  plan: ReturnType<typeof planPaseliRegistrations>;
}

export function getPaseliHistoryRange(anchor = new Date()): { from: string; months: number } {
  const anchorMonth = getJstYearMonthKey(anchor);
  const months = getHistoryMaxMonthsFromAnchor(anchorMonth);
  const oldestMonth = getHistoryMonthFromAnchor(anchorMonth, months - 1);
  return { from: `${oldestMonth}-01`, months };
}

async function openCurrentCashFlowPage(page: Page): Promise<CashFlowPeriod> {
  await page.goto(mfUrls.cashFlow, { waitUntil: "domcontentloaded" });
  await page.locator("#cf-detail-table").waitFor({ state: "visible", timeout: 10000 });
  await ensureCurrentCashFlowView(page);
  return readDisplayedCashFlowPeriod(page);
}

async function moveToAccountingPeriod(
  page: Page,
  target: Pick<CashFlowPeriod, "month" | "periodStart" | "periodEnd">,
  currentPeriod?: CashFlowPeriod,
): Promise<CashFlowPeriod> {
  let activePeriod = currentPeriod ?? (await readDisplayedCashFlowPeriod(page));
  while (activePeriod.month !== target.month) {
    const direction = activePeriod.periodStart > target.periodStart ? "previous" : "next";
    const nextPeriod = await moveCashFlowPeriod(page, direction);
    if (!nextPeriod) {
      throw new Error(`Could not open Money Forward accounting month ${target.month}.`);
    }
    activePeriod = nextPeriod;
  }

  if (
    activePeriod.periodStart !== target.periodStart ||
    activePeriod.periodEnd !== target.periodEnd
  ) {
    throw new Error(`Money Forward accounting month ${target.month} changed during PASELI import.`);
  }
  return activePeriod;
}

async function readAccountingMonth(page: Page, period: CashFlowPeriod): Promise<PeriodPayments> {
  const currentPeriod = await openCurrentCashFlowPage(page);
  await moveToAccountingPeriod(page, period, currentPeriod);
  const summary = await extractCashFlowFromPage(page, period);
  if (summary.month !== period.month) {
    throw new Error("Cash flow month changed while verifying PASELI payment history.");
  }
  return { ...period, payments: [], items: summary.items };
}

async function locatePaymentPeriods(
  page: Page,
  payments: readonly PaseliTransaction[],
  historyRange: Pick<ReturnType<typeof getPaseliHistoryRange>, "from">,
): Promise<Map<string, PeriodPayments>> {
  let period = await openCurrentCashFlowPage(page);
  const periods = new Map<string, PeriodPayments>();
  const unmatchedDates = new Set(payments.map((payment) => payment.date));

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

async function delayBetweenPayments(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

function pendingPaymentError(month: string): Error {
  return new Error(
    `A PASELI payment is awaiting confirmation for Money Forward accounting month ${month}. Make sure an expense with the same date, amount, and content is present, then retry.`,
  );
}

async function importIntoMoneyForward(
  page: Page,
  transactions: readonly PaseliTransaction[],
  historyRange: { from: string; months: number },
): Promise<void> {
  const db = getDb();
  const mappings = await getPaseliPaymentMappings(db);
  const transactionsById = new Map(
    transactions.map((transaction) => [transaction.id, transaction]),
  );
  const registeredIds = new Set(mappings.map((mapping) => mapping.crawlersTransactionId));
  const confirmedMoneyForwardIds = new Set(
    mappings.flatMap((mapping) =>
      mapping.moneyForwardTransactionId === null ? [] : [mapping.moneyForwardTransactionId],
    ),
  );
  const pendingPayments = mappings.flatMap((mapping) => {
    if (mapping.moneyForwardTransactionId !== null) return [];
    const transaction = transactionsById.get(mapping.crawlersTransactionId);
    if (!transaction) {
      throw new Error("Could not find a pending PASELI payment in crawler history.");
    }
    return transaction.kind === "payment" && transaction.date >= historyRange.from
      ? [transaction]
      : [];
  });
  const newPayments = selectPendingPaseliPayments(transactions, registeredIds, historyRange.from);
  const paymentsToInspect = [...pendingPayments, ...newPayments];
  if (paymentsToInspect.length === 0) return;

  info(`Reconciling ${paymentsToInspect.length} PASELI payment(s).`);
  const groupScope = await createGroupScope(page);
  try {
    await switchGroup(page, NO_GROUP_ID);
    const periodPayments = await locatePaymentPeriods(page, paymentsToInspect, historyRange);
    const pendingIds = new Set(pendingPayments.map((payment) => payment.id));
    const periodPlans: PeriodPlan[] = [...periodPayments.values()].map((period) => {
      const pendingInPeriod = period.payments.filter((payment) => pendingIds.has(payment.id));
      const pendingPlan = planPaseliRegistrations(
        pendingInPeriod,
        period.items,
        confirmedMoneyForwardIds,
      );
      const usedMoneyForwardIds = new Set([
        ...confirmedMoneyForwardIds,
        ...pendingPlan.mappings.map((mapping) => mapping.moneyForwardTransactionId),
      ]);
      const newInPeriod = period.payments.filter((payment) => !pendingIds.has(payment.id));
      const plan = planPaseliRegistrations(newInPeriod, period.items, usedMoneyForwardIds);
      return {
        period,
        pendingMappings: pendingPlan.mappings,
        unresolvedPending: pendingPlan.registrations,
        plan,
      };
    });

    for (const { pendingMappings } of periodPlans) {
      for (const mapping of pendingMappings) {
        await confirmPaseliPaymentMapping(
          db,
          mapping.crawlersTransactionId,
          mapping.moneyForwardTransactionId,
        );
        confirmedMoneyForwardIds.add(mapping.moneyForwardTransactionId);
      }
    }
    const unresolved = periodPlans.find(({ unresolvedPending }) => unresolvedPending.length > 0);
    if (unresolved) throw pendingPaymentError(unresolved.period.month);

    const existingMappings = periodPlans.flatMap(({ plan }) => plan.mappings);
    if (existingMappings.length > 0) {
      await recordPaseliPaymentMappings(db, existingMappings);
    }
    for (const mapping of existingMappings) {
      confirmedMoneyForwardIds.add(mapping.moneyForwardTransactionId);
    }

    const plans = periodPlans.toSorted((left, right) =>
      left.period.periodStart.localeCompare(right.period.periodStart),
    );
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
      if (plan.registrations.length === 0) continue;
      await moveToAccountingPeriod(page, period);

      for (const payment of plan.registrations) {
        if (hasSubmittedPayment) await delayBetweenPayments();
        const beforeItems = await extractCashFlowFromPage(page, period);
        if (beforeItems.month !== period.month) {
          throw new Error("Cash flow month changed before PASELI payment registration.");
        }
        const previousMoneyForwardIds = new Set(beforeItems.items.map((item) => item.mfId));

        await submitPaseliPayment(page, payment, paseliAccountHash ?? "");
        hasSubmittedPayment = true;
        await recordPaseliPaymentMappings(db, [
          { crawlersTransactionId: payment.id, moneyForwardTransactionId: null },
        ]);

        const refreshed = await readAccountingMonth(page, period);
        const moneyForwardTransactionId = findNewPaseliPaymentRow(
          previousMoneyForwardIds,
          refreshed.items,
          payment,
          period.month,
        );
        await confirmPaseliPaymentMapping(db, payment.id, moneyForwardTransactionId);
        confirmedMoneyForwardIds.add(moneyForwardTransactionId);
      }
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
