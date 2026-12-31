import { getJstYearMonthKey } from "@mf-dashboard/date-utils";
import { getDb } from "@mf-dashboard/db";
import {
  confirmPaseliPaymentMapping,
  getPaseliPaymentMappings,
  recordPaseliPaymentMappings,
} from "@mf-dashboard/db/repository/paseli-payments";
import {
  getPaseliChargeCandidateRows,
  registerCashFlowRefetchMonth,
  type PaseliChargeCandidateRow,
} from "@mf-dashboard/db/repository/transactions";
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
import {
  getPaseliAccountHash,
  getPaseliTransferAccountHash,
  isPaseliTransferTarget,
  openPaseliTransferEditor,
  readPaseliChargeRowState,
  submitPaseliTransferTarget,
  submitPaseliPayment,
  switchPaseliChargeToTransfer,
} from "./money-forward.js";
import {
  findNewPaseliPaymentRow,
  planPaseliRegistrations,
  selectUnregisteredPaseliPayments,
} from "./reconcile.js";
import { getPaseliChargeAction, selectPaseliChargeCandidates } from "./transfer.js";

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

function awaitingConfirmationError(month: string, paymentCount: number): Error {
  return new Error(
    `${paymentCount} PASELI payment(s) are awaiting confirmation for Money Forward accounting month ${month}. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.`,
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
    const recoveryPlan = planPaseliRegistrations(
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
      unresolvedAwaitingConfirmation: recoveryPlan.registrations,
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

    for (const { period, recoveredMappings } of periodPlans) {
      if (recoveredMappings.length > 0) {
        await registerCashFlowRefetchMonth(db, period.month);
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
        unresolved.unresolvedAwaitingConfirmation.length,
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

interface PaseliChargePeriod extends CashFlowPeriod {
  candidates: PaseliChargeCandidateRow[];
}

async function locatePaseliChargePeriods(
  page: Page,
  candidates: readonly PaseliChargeCandidateRow[],
  oldestDate: string,
): Promise<PaseliChargePeriod[]> {
  let period = await openCurrentCashFlowPage(page);
  const unmatched = new Set(candidates.map((candidate) => candidate.mfId));
  const periods: PaseliChargePeriod[] = [];

  while (period.periodEnd >= oldestDate) {
    const inPeriod = candidates.filter(
      (candidate) =>
        unmatched.has(candidate.mfId) &&
        candidate.date >= period.periodStart &&
        candidate.date <= period.periodEnd,
    );
    if (inPeriod.length > 0) {
      periods.push({ ...period, candidates: inPeriod });
      for (const candidate of inPeriod) unmatched.delete(candidate.mfId);
    }
    if (unmatched.size === 0) break;
    const previous = await moveCashFlowPeriod(page, "previous");
    if (!previous) break;
    period = previous;
  }

  if (unmatched.size > 0) {
    throw new Error("Could not map PASELI charge candidates to available accounting months.");
  }
  return periods;
}

function candidateActionCounts(
  period: PaseliChargePeriod,
  states: ReadonlyMap<string, Awaited<ReturnType<typeof readPaseliChargeRowState>>>,
): { refresh: boolean } {
  let refresh = false;
  for (const candidate of period.candidates) {
    const state = states.get(candidate.mfId);
    if (!state || !state.found) {
      refresh = true;
      continue;
    }
    const action = getPaseliChargeAction(state);
    if (action === "switch-and-set-target" || action === "set-target" || action === "already-set") {
      refresh = true;
    }
  }
  return { refresh };
}

async function importPaseliCharges(
  page: Page,
  transactions: readonly PaseliTransaction[],
  historyRange: Pick<ReturnType<typeof getPaseliHistoryRange>, "from">,
): Promise<void> {
  if (transactions.length === 0) return;
  const oldestHistoryDate = transactions.reduce(
    (oldest, transaction) => (transaction.date < oldest ? transaction.date : oldest),
    transactions[0]!.date,
  );
  const db = getDb();
  const rows = await getPaseliChargeCandidateRows(db, historyRange.from);
  const candidates = selectPaseliChargeCandidates(rows, historyRange.from, oldestHistoryDate);
  if (candidates.length === 0) return;

  const groupScope = await createGroupScope(page);
  if (!groupScope.originalGroup) {
    throw new Error("Could not read the original Money Forward group selection.");
  }

  try {
    await switchGroup(page, NO_GROUP_ID);
    const periods = await locatePaseliChargePeriods(page, candidates, oldestHistoryDate);
    const statesByPeriod = new Map<
      PaseliChargePeriod,
      Map<string, Awaited<ReturnType<typeof readPaseliChargeRowState>>>
    >();
    for (const period of periods) {
      await moveToAccountingPeriod(page, period);
      const states = new Map<string, Awaited<ReturnType<typeof readPaseliChargeRowState>>>();
      for (const candidate of period.candidates) {
        states.set(candidate.mfId, await readPaseliChargeRowState(page, candidate.mfId));
      }
      statesByPeriod.set(period, states);
      const counts = candidateActionCounts(period, states);
      if (counts.refresh) await registerCashFlowRefetchMonth(db, period.month);
    }

    const needsDestination = periods.some((period) =>
      period.candidates.some((candidate) => {
        const state = statesByPeriod.get(period)?.get(candidate.mfId);
        const action = state ? getPaseliChargeAction(state) : "skip";
        return action === "set-target";
      }),
    );
    if (needsDestination) {
      const period = periods.find((candidatePeriod) =>
        candidatePeriod.candidates.some((candidate) => {
          const state = statesByPeriod.get(candidatePeriod)?.get(candidate.mfId);
          return state !== undefined && getPaseliChargeAction(state) === "set-target";
        }),
      );
      const candidate = period?.candidates.find((row) => {
        const state = statesByPeriod.get(period)?.get(row.mfId);
        return state !== undefined && getPaseliChargeAction(state) === "set-target";
      });
      if (!period || !candidate)
        throw new Error("Could not inspect a PASELI transfer destination.");
      await moveToAccountingPeriod(page, period);
      await openPaseliTransferEditor(page, candidate.mfId);
      await getPaseliTransferAccountHash(page);
      await reloadAccountingMonth(page, period);
    }

    let changedCandidates = 0;
    let paseliTargetAccountHash: string | null = null;
    for (const period of periods) {
      await moveToAccountingPeriod(page, period);
      for (const candidate of period.candidates) {
        const state = await readPaseliChargeRowState(page, candidate.mfId);
        const action = getPaseliChargeAction(state);
        if (action !== "switch-and-set-target" && action !== "set-target") continue;
        if (changedCandidates > 0) await delayBetweenPayments();

        if (action === "switch-and-set-target") {
          await switchPaseliChargeToTransfer(page, candidate.mfId);
          await reloadAccountingMonth(page, period);
          const updatedState = await readPaseliChargeRowState(page, candidate.mfId);
          if (!updatedState.found || !updatedState.isTransfer || updatedState.hasTransferTarget) {
            throw new Error(
              "Money Forward did not switch a PASELI charge to an unresolved transfer.",
            );
          }
        }

        await openPaseliTransferEditor(page, candidate.mfId);
        paseliTargetAccountHash ??= await getPaseliTransferAccountHash(page);
        await submitPaseliTransferTarget(page, paseliTargetAccountHash);
        changedCandidates += 1;
        await reloadAccountingMonth(page, period);
        const verifiedState = await readPaseliChargeRowState(page, candidate.mfId);
        if (
          !verifiedState.found ||
          !verifiedState.isTransfer ||
          !verifiedState.hasTransferTarget ||
          !(await isPaseliTransferTarget(page, candidate.mfId))
        ) {
          throw new Error("Money Forward did not save the PASELI transfer destination.");
        }
      }
    }
    info(`Processed ${changedCandidates} PASELI charge transfer(s).`);
  } catch (error) {
    try {
      await groupScope[Symbol.asyncDispose]();
    } catch {
      warn(
        "Could not restore the original Money Forward group selection after PASELI charge transfer failed.",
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
  await importPaseliCharges(page, crawlResult.transactions, historyRange);
}
