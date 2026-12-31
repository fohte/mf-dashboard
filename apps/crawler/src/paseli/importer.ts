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
  planAwaitingConfirmationRecovery,
  planPaseliRegistrations,
  selectUnregisteredPaseliPayments,
} from "./reconcile.js";

interface PeriodPayments extends CashFlowPeriod {
  payments: PaseliTransaction[];
  items: CashFlowItem[];
}

interface PeriodPlan {
  period: PeriodPayments;
  recoveredMappings: ReturnType<typeof planPaseliRegistrations>["mappings"];
  unresolvedAwaitingConfirmation: PaseliTransaction[];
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
  let previousDirection: "previous" | "next" | null = null;
  while (activePeriod.month !== target.month) {
    const direction = activePeriod.periodStart > target.periodStart ? "previous" : "next";
    if (previousDirection !== null && direction !== previousDirection) {
      throw new Error(`Could not open Money Forward accounting month ${target.month}.`);
    }
    const nextPeriod = await moveCashFlowPeriod(page, direction);
    if (!nextPeriod) {
      throw new Error(`Could not open Money Forward accounting month ${target.month}.`);
    }
    previousDirection = direction;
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

async function readPeriodItems(page: Page, period: CashFlowPeriod): Promise<CashFlowItem[]> {
  const summary = await extractCashFlowFromPage(page, period);
  if (summary.month !== period.month) {
    throw new Error("Cash flow month changed while reading PASELI payment history.");
  }
  return summary.items;
}

async function reloadAccountingMonth(page: Page, period: CashFlowPeriod): Promise<CashFlowItem[]> {
  const currentPeriod = await openCurrentCashFlowPage(page);
  await moveToAccountingPeriod(page, period, currentPeriod);
  return readPeriodItems(page, period);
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
      const items = await readPeriodItems(page, period);
      periods.set(period.month, { ...period, payments: periodPayments, items });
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

function awaitingConfirmationError(month: string, paymentIds: readonly number[]): Error {
  return new Error(
    `A PASELI payment is awaiting confirmation for Money Forward accounting month ${month} (crawlers transaction IDs: ${paymentIds.join(", ")}). Make sure an expense with the same date, amount, and content is present, then retry.`,
  );
}

function buildPeriodPlans(
  periods: readonly PeriodPayments[],
  awaitingConfirmationIds: ReadonlySet<number>,
  confirmedMoneyForwardIds: ReadonlySet<string>,
): PeriodPlan[] {
  return periods.map((period) => {
    const awaitingConfirmationInPeriod = period.payments.filter((payment) =>
      awaitingConfirmationIds.has(payment.id),
    );
    const recoveryPlan = planAwaitingConfirmationRecovery(
      awaitingConfirmationInPeriod,
      period.items,
      confirmedMoneyForwardIds,
    );
    const usedMoneyForwardIds = new Set([
      ...confirmedMoneyForwardIds,
      ...recoveryPlan.mappings.map((mapping) => mapping.moneyForwardTransactionId),
    ]);
    const newInPeriod = period.payments.filter(
      (payment) => !awaitingConfirmationIds.has(payment.id),
    );

    return {
      period,
      recoveredMappings: recoveryPlan.mappings,
      unresolvedAwaitingConfirmation: recoveryPlan.unresolved,
      plan: planPaseliRegistrations(newInPeriod, period.items, usedMoneyForwardIds),
    };
  });
}

async function submitAndConfirmPayment(
  db: ReturnType<typeof getDb>,
  page: Page,
  payment: PaseliTransaction,
  period: CashFlowPeriod,
  paseliAccountHash: string,
  currentItems: readonly CashFlowItem[],
): Promise<CashFlowItem[]> {
  const previousMoneyForwardIds = new Set(currentItems.map((item) => item.mfId));
  await submitPaseliPayment(page, payment, paseliAccountHash);
  await recordPaseliPaymentMappings(db, [
    {
      crawlersTransactionId: payment.id,
      moneyForwardTransactionId: null,
      paymentDate: payment.date,
      paymentDescription: payment.description,
      paymentAmount: payment.amount,
    },
  ]);

  const refreshedItems = await reloadAccountingMonth(page, period);
  const moneyForwardTransactionId = findNewPaseliPaymentRow(
    previousMoneyForwardIds,
    refreshedItems,
    payment,
    period.month,
  );
  await confirmPaseliPaymentMapping(db, payment.id, moneyForwardTransactionId);
  return refreshedItems;
}

async function importIntoMoneyForward(
  page: Page,
  transactions: readonly PaseliTransaction[],
  historyRange: { from: string; months: number },
): Promise<void> {
  const db = getDb();
  const mappings = await getPaseliPaymentMappings(db);
  const registeredIds = new Set(mappings.map((mapping) => mapping.crawlersTransactionId));
  const confirmedMoneyForwardIds = new Set(
    mappings.flatMap((mapping) =>
      mapping.moneyForwardTransactionId === null ? [] : [mapping.moneyForwardTransactionId],
    ),
  );
  const awaitingConfirmationPayments = mappings.flatMap((mapping) =>
    mapping.moneyForwardTransactionId === null && mapping.paymentDate >= historyRange.from
      ? [
          {
            id: mapping.crawlersTransactionId,
            date: mapping.paymentDate,
            kind: "payment" as const,
            description: mapping.paymentDescription,
            amount: mapping.paymentAmount,
          },
        ]
      : [],
  );
  const newPayments = selectUnregisteredPaseliPayments(
    transactions,
    registeredIds,
    historyRange.from,
  );
  const paymentsToInspect = [...awaitingConfirmationPayments, ...newPayments];
  if (paymentsToInspect.length === 0) return;

  info(`Reconciling ${paymentsToInspect.length} PASELI payment(s).`);
  const groupScope = await createGroupScope(page);
  if (!groupScope.originalGroup) {
    throw new Error("Could not read the original Money Forward group selection.");
  }

  try {
    await switchGroup(page, NO_GROUP_ID);
    const periodPayments = await locatePaymentPeriods(page, paymentsToInspect, historyRange);
    const awaitingConfirmationIds = new Set(
      awaitingConfirmationPayments.map((payment) => payment.id),
    );
    const periodPlans = buildPeriodPlans(
      [...periodPayments.values()],
      awaitingConfirmationIds,
      confirmedMoneyForwardIds,
    );

    const refetchedMonths = new Set<string>();
    for (const { period, recoveredMappings } of periodPlans) {
      if (recoveredMappings.length > 0) {
        await registerCashFlowRefetchMonth(db, period.month);
        refetchedMonths.add(period.month);
      }
      for (const mapping of recoveredMappings) {
        await confirmPaseliPaymentMapping(
          db,
          mapping.crawlersTransactionId,
          mapping.moneyForwardTransactionId,
        );
      }
    }
    const unresolved = periodPlans.find(
      ({ unresolvedAwaitingConfirmation }) => unresolvedAwaitingConfirmation.length > 0,
    );
    if (unresolved) {
      throw awaitingConfirmationError(
        unresolved.period.month,
        unresolved.unresolvedAwaitingConfirmation.map(({ id }) => id),
      );
    }

    const existingMappings = periodPlans.flatMap(({ plan }) => plan.mappings);
    if (existingMappings.length > 0) {
      await recordPaseliPaymentMappings(db, existingMappings);
    }

    const plans = periodPlans.toSorted((left, right) =>
      left.period.periodStart.localeCompare(right.period.periodStart),
    );
    const registrationMonths = plans
      .filter(({ plan }) => plan.registrations.length > 0)
      .map(({ period }) => period.month);

    let paseliAccountHash: string | null = null;
    if (registrationMonths.length > 0) {
      paseliAccountHash = await getPaseliAccountHash(page);
      for (const month of registrationMonths) {
        if (refetchedMonths.has(month)) continue;
        await registerCashFlowRefetchMonth(db, month);
      }
    }

    let hasSubmittedPayment = false;
    for (const { period, plan } of plans) {
      if (plan.registrations.length === 0) continue;
      await moveToAccountingPeriod(page, period);
      let currentItems = await readPeriodItems(page, period);

      for (const payment of plan.registrations) {
        if (hasSubmittedPayment) await delayBetweenPayments();
        currentItems = await submitAndConfirmPayment(
          db,
          page,
          payment,
          period,
          paseliAccountHash ?? "",
          currentItems,
        );
        hasSubmittedPayment = true;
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
