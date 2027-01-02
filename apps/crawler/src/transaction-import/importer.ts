import { getJstYearMonthKey } from "@mf-dashboard/date-utils";
import { getDb } from "@mf-dashboard/db";
import {
  confirmImportedPaymentMapping,
  getImportedPaymentMappings,
  recordImportedPaymentMappings,
} from "@mf-dashboard/db/repository/imported-payments";
import { getManualExpenses, type ManualExpense } from "@mf-dashboard/db/repository/manual-expenses";
import {
  getImportedChargeCandidateRows,
  registerCashFlowRefetchMonth,
  type ImportedChargeCandidateRow,
} from "@mf-dashboard/db/repository/transactions";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import {
  locateAccountingPeriods,
  moveToAccountingPeriod,
  openCurrentCashFlowPage,
  readPeriodItems,
  reloadAccountingMonth,
  reloadAccountingMonthView,
  withNoGroup,
} from "../expense-registration.js";
import {
  getHistoryMaxMonthsFromAnchor,
  getHistoryMonth,
  getHistoryMonthFromAnchor,
} from "../history-months.js";
import { info, warn } from "../logger.js";
import { type CashFlowPeriod, moveCashFlowPeriod } from "../scrapers/cash-flow-history.js";
import { fetchImportedTransactions, type ImportedTransaction } from "./api.js";
import {
  assertImportedAccountsAvailable,
  getImportedAccountHash,
  getImportedTransferAccountHash,
  isImportedTransferTarget,
  openImportedTransferEditor,
  readImportedChargeRowState,
  submitImportedTransferTarget,
  submitImportedPayment,
  switchImportedChargeToTransfer,
} from "./money-forward.js";
import {
  findForeignManualExpenseIds,
  findNewImportedPaymentRow,
  planImportedRegistrations,
  selectUnregisteredImportedPayments,
} from "./reconcile.js";
import {
  getImportedChargeAction,
  selectImportedChargeCandidates,
  type ImportedChargeRowState,
} from "./transfer.js";

interface PeriodPayments extends CashFlowPeriod {
  entries: ImportedTransaction[];
  items: CashFlowItem[];
}

interface PeriodPlan {
  period: PeriodPayments;
  recoveredMappings: ReturnType<typeof planImportedRegistrations>["mappings"];
  unresolvedAwaitingConfirmation: ImportedTransaction[];
  plan: ReturnType<typeof planImportedRegistrations>;
}

export function getImportedHistoryRange(anchor = new Date()): { from: string; months: number } {
  const anchorMonth = getJstYearMonthKey(anchor);
  const months = getHistoryMaxMonthsFromAnchor(anchorMonth);
  const oldestMonth = getHistoryMonthFromAnchor(anchorMonth, months - 1);
  return { from: `${oldestMonth}-01`, months };
}

async function delayBetweenPayments(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

function awaitingConfirmationError(month: string, paymentCount: number): Error {
  return new Error(
    `${paymentCount} source payment(s) are awaiting confirmation for Money Forward accounting month ${month}. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.`,
  );
}

function buildPeriodPlans(
  periods: readonly PeriodPayments[],
  awaitingConfirmationIds: ReadonlySet<number>,
  confirmedMoneyForwardIds: ReadonlySet<string>,
  manualExpenses: readonly ManualExpense[],
  account: string,
): PeriodPlan[] {
  return periods.map((period) => {
    const claimedIds = new Set([
      ...confirmedMoneyForwardIds,
      ...findForeignManualExpenseIds(
        manualExpenses,
        period.items,
        account,
        confirmedMoneyForwardIds,
      ),
    ]);
    const awaitingConfirmationInPeriod = period.entries.filter((payment) =>
      awaitingConfirmationIds.has(payment.id),
    );
    const recoveryPlan = planImportedRegistrations(
      awaitingConfirmationInPeriod,
      period.items,
      claimedIds,
    );
    const usedMoneyForwardIds = new Set([
      ...claimedIds,
      ...recoveryPlan.mappings.map((mapping) => mapping.moneyForwardTransactionId),
    ]);
    const newInPeriod = period.entries.filter(
      (payment) => !awaitingConfirmationIds.has(payment.id),
    );

    return {
      period,
      recoveredMappings: recoveryPlan.mappings,
      unresolvedAwaitingConfirmation: recoveryPlan.registrations,
      plan: planImportedRegistrations(newInPeriod, period.items, usedMoneyForwardIds),
    };
  });
}

async function submitAndConfirmPayment(
  db: ReturnType<typeof getDb>,
  page: Page,
  payment: ImportedTransaction,
  period: CashFlowPeriod,
  importedAccountHash: string,
  currentItems: readonly CashFlowItem[],
): Promise<CashFlowItem[]> {
  const previousMoneyForwardIds = new Set(currentItems.map((item) => item.mfId));
  await submitImportedPayment(page, payment, importedAccountHash);
  await recordImportedPaymentMappings(db, [
    {
      sourceTransactionId: payment.id,
      moneyForwardTransactionId: null,
      paymentDate: payment.date,
      paymentDescription: payment.description,
      paymentAmount: payment.amount,
    },
  ]);

  const refreshedItems = await reloadAccountingMonth(page, period);
  const moneyForwardTransactionId = findNewImportedPaymentRow(
    previousMoneyForwardIds,
    refreshedItems,
    payment,
    period.month,
  );
  await confirmImportedPaymentMapping(db, payment.id, moneyForwardTransactionId);
  return refreshedItems;
}

async function importIntoMoneyForward(
  page: Page,
  transactions: readonly ImportedTransaction[],
  account: string,
  historyRange: { from: string; months: number },
): Promise<void> {
  const db = getDb();
  const mappings = await getImportedPaymentMappings(db);
  const registeredIds = new Set(mappings.map((mapping) => mapping.sourceTransactionId));
  const confirmedMoneyForwardIds = new Set(
    mappings.flatMap((mapping) =>
      mapping.moneyForwardTransactionId === null ? [] : [mapping.moneyForwardTransactionId],
    ),
  );
  const awaitingConfirmationPayments = mappings.flatMap((mapping) =>
    mapping.moneyForwardTransactionId === null && mapping.paymentDate >= historyRange.from
      ? [
          {
            id: mapping.sourceTransactionId,
            date: mapping.paymentDate,
            kind: "payment" as const,
            description: mapping.paymentDescription,
            amount: mapping.paymentAmount,
          },
        ]
      : [],
  );
  const newPayments = selectUnregisteredImportedPayments(
    transactions,
    registeredIds,
    historyRange.from,
  );
  const paymentsToInspect = [...awaitingConfirmationPayments, ...newPayments];
  if (paymentsToInspect.length === 0) return;

  info(`Reconciling ${paymentsToInspect.length} source payment(s).`);
  await withNoGroup(page, "transaction import", async () => {
    const periodPayments = await locateAccountingPeriods(
      page,
      paymentsToInspect,
      historyRange.from,
    );
    if (!periodPayments) {
      throw new Error(
        "Could not map all source payments to available Money Forward accounting months.",
      );
    }
    const awaitingConfirmationIds = new Set(
      awaitingConfirmationPayments.map((payment) => payment.id),
    );
    const periodPlans = buildPeriodPlans(
      periodPayments,
      awaitingConfirmationIds,
      confirmedMoneyForwardIds,
      await getManualExpenses(db),
      account,
    );

    for (const { period, recoveredMappings } of periodPlans) {
      if (recoveredMappings.length > 0) {
        await registerCashFlowRefetchMonth(db, period.month);
      }
      for (const mapping of recoveredMappings) {
        await confirmImportedPaymentMapping(
          db,
          mapping.sourceTransactionId,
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
      await recordImportedPaymentMappings(db, existingMappings);
    }

    const plans = periodPlans.toSorted((left, right) =>
      left.period.periodStart.localeCompare(right.period.periodStart),
    );
    const registrationMonths = plans
      .filter(({ plan }) => plan.registrations.length > 0)
      .map(({ period }) => period.month);

    let importedAccountHash: string | null = null;
    if (registrationMonths.length > 0) {
      importedAccountHash = await getImportedAccountHash(page, account);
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
          importedAccountHash ?? "",
          currentItems,
        );
        hasSubmittedPayment = true;
      }
    }
  });
}

interface ImportedChargePeriod extends CashFlowPeriod {
  candidates: ImportedChargeCandidateRow[];
  states: Map<string, ImportedChargeRowState>;
}

async function locateImportedChargePeriods(
  page: Page,
  candidates: readonly ImportedChargeCandidateRow[],
  oldestDate: string,
): Promise<ImportedChargePeriod[]> {
  let period = await openCurrentCashFlowPage(page);
  const unmatched = new Set(candidates.map((candidate) => candidate.mfId));
  const periods: ImportedChargePeriod[] = [];

  while (period.periodEnd >= oldestDate) {
    const inPeriod = candidates.filter(
      (candidate) =>
        unmatched.has(candidate.mfId) &&
        candidate.date >= period.periodStart &&
        candidate.date <= period.periodEnd,
    );
    if (inPeriod.length > 0) {
      const states = new Map<string, ImportedChargeRowState>();
      for (const candidate of inPeriod) {
        states.set(candidate.mfId, await readImportedChargeRowState(page, candidate.mfId));
      }
      periods.push({ ...period, candidates: inPeriod, states });
      for (const candidate of inPeriod) unmatched.delete(candidate.mfId);
    }
    if (unmatched.size === 0) break;
    const previous = await moveCashFlowPeriod(page, "previous");
    if (!previous) break;
    period = previous;
  }

  if (unmatched.size > 0) {
    throw new Error("Could not map source charge candidates to available accounting months.");
  }
  return periods;
}

function needsCashFlowRefetch(period: ImportedChargePeriod): boolean {
  return period.candidates.some((candidate) => {
    const state = period.states.get(candidate.mfId);
    if (!state?.found) return true;

    const action = getImportedChargeAction(state);
    return (
      action === "switch-and-set-target" ||
      action === "set-target" ||
      (action === "already-set" && candidate.type === "expense")
    );
  });
}

function getCandidateAction(period: ImportedChargePeriod, candidate: ImportedChargeCandidateRow) {
  const state = period.states.get(candidate.mfId);
  return state ? getImportedChargeAction(state) : "skip";
}

function countUnrecognizedRows(period: ImportedChargePeriod): number {
  return period.candidates.filter((candidate) => {
    const state = period.states.get(candidate.mfId);
    return (
      !state?.found ||
      (!state.isManual && !state.isExcluded && getImportedChargeAction(state) === "skip")
    );
  }).length;
}

async function updateImportedChargeCandidate(
  page: Page,
  period: ImportedChargePeriod,
  candidate: ImportedChargeCandidateRow,
  account: string,
  currentTargetHash: string | null,
  waitBeforeChange: boolean,
): Promise<{ changed: boolean; targetHash: string | null }> {
  const action = getImportedChargeAction(await readImportedChargeRowState(page, candidate.mfId));
  if (action !== "switch-and-set-target" && action !== "set-target") {
    return { changed: false, targetHash: currentTargetHash };
  }
  if (waitBeforeChange) await delayBetweenPayments();

  if (action === "switch-and-set-target") {
    await switchImportedChargeToTransfer(page, candidate.mfId);
    await reloadAccountingMonthView(page, period);
    const updatedState = await readImportedChargeRowState(page, candidate.mfId);
    if (!updatedState.found || !updatedState.isTransfer || updatedState.hasTransferTarget) {
      throw new Error("Money Forward did not switch a source charge to an unresolved transfer.");
    }
  }

  await openImportedTransferEditor(page, candidate.mfId);
  const targetHash = currentTargetHash ?? (await getImportedTransferAccountHash(page, account));
  await submitImportedTransferTarget(page, targetHash);
  await reloadAccountingMonthView(page, period);
  const verifiedState = await readImportedChargeRowState(page, candidate.mfId);
  if (
    !verifiedState.found ||
    !verifiedState.isTransfer ||
    !verifiedState.hasTransferTarget ||
    !(await isImportedTransferTarget(page, candidate.mfId, account))
  ) {
    throw new Error("Money Forward did not save the source transfer destination.");
  }
  return { changed: true, targetHash };
}

async function importImportedCharges(
  page: Page,
  transactions: readonly ImportedTransaction[],
  account: string,
): Promise<void> {
  if (transactions.length === 0) return;
  const oldestHistoryDate = transactions.reduce(
    (oldest, transaction) => (transaction.date < oldest ? transaction.date : oldest),
    transactions[0]!.date,
  );
  // Charge changes rewrite Money Forward rows, so they stay within the current and two previous
  // calendar months even when the database holds older history.
  const windowStart = `${getHistoryMonth(new Date(), 2)}-01`;
  const oldestDate = windowStart > oldestHistoryDate ? windowStart : oldestHistoryDate;
  const db = getDb();
  const rows = await getImportedChargeCandidateRows(db, oldestDate);
  const candidates = selectImportedChargeCandidates(rows, oldestDate, account);
  if (candidates.length === 0) return;

  await withNoGroup(page, "source charge transfer", async () => {
    const periods = await locateImportedChargePeriods(page, candidates, oldestDate);
    for (const period of periods) {
      if (needsCashFlowRefetch(period)) {
        await registerCashFlowRefetchMonth(db, period.month);
      }
      const unrecognizedCount = countUnrecognizedRows(period);
      if (unrecognizedCount > 0) {
        warn(
          `Skipped ${unrecognizedCount} source charge candidate(s) in Money Forward accounting month ${period.month} because the row was unavailable or unsupported.`,
        );
      }
    }

    const chronologicalPeriods = periods.toReversed();
    const hasSwitchableCandidate = chronologicalPeriods.some((period) =>
      period.candidates.some(
        (candidate) => getCandidateAction(period, candidate) === "switch-and-set-target",
      ),
    );
    if (hasSwitchableCandidate) await assertImportedAccountsAvailable(page, account);

    const preflightTarget = chronologicalPeriods
      .flatMap((period) => period.candidates.map((candidate) => ({ period, candidate })))
      .find(({ period, candidate }) => getCandidateAction(period, candidate) === "set-target");
    let importedTargetAccountHash: string | null = null;
    if (preflightTarget) {
      await moveToAccountingPeriod(page, preflightTarget.period);
      await openImportedTransferEditor(page, preflightTarget.candidate.mfId);
      importedTargetAccountHash = await getImportedTransferAccountHash(page, account);
      await reloadAccountingMonthView(page, preflightTarget.period);
    }

    let changedCandidates = 0;
    const actionablePeriods = chronologicalPeriods.filter((period) =>
      period.candidates.some((candidate) => {
        const action = getCandidateAction(period, candidate);
        return action === "switch-and-set-target" || action === "set-target";
      }),
    );
    for (const period of actionablePeriods) {
      await moveToAccountingPeriod(page, period);
      for (const candidate of period.candidates) {
        const result = await updateImportedChargeCandidate(
          page,
          period,
          candidate,
          account,
          importedTargetAccountHash,
          changedCandidates > 0,
        );
        if (!result.changed) continue;
        changedCandidates += 1;
        importedTargetAccountHash = result.targetHash;
      }
    }
    info(`Processed ${changedCandidates} source charge transfer(s).`);
  });
}

export async function runImportedPaymentImport(
  page: Page,
  apiUrl: string | null | undefined = process.env.TRANSACTION_IMPORT_URL,
): Promise<void> {
  const configuredApiUrl = apiUrl?.trim();
  if (!configuredApiUrl) return;

  const historyRange = getImportedHistoryRange();
  const result = await fetchImportedTransactions(configuredApiUrl, historyRange.from);
  if (result.refreshError) warn(result.refreshError);
  await importIntoMoneyForward(page, result.transactions, result.account, historyRange);
  await importImportedCharges(page, result.transactions, result.account);
  if (result.refreshError) {
    throw new Error(result.refreshError);
  }
}
