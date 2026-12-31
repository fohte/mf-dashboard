import type { PaseliPaymentMapping } from "@mf-dashboard/db/repository/paseli-payments";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { PaseliTransaction } from "./api.js";

export interface PaseliPaymentGroup {
  key: string;
  payments: PaseliTransaction[];
}

export interface PaseliRegistrationPlan {
  mappings: ConfirmedPaseliPaymentMapping[];
  registrations: PaseliTransaction[];
}

export interface AwaitingConfirmationRecoveryPlan {
  mappings: ConfirmedPaseliPaymentMapping[];
  unresolved: PaseliTransaction[];
}

interface ConfirmedPaseliPaymentMapping extends PaseliPaymentMapping {
  moneyForwardTransactionId: string;
}

export function normalizePaseliDescription(description: string): string {
  return description.normalize("NFKC").replace(/\s+/gu, "");
}

export function selectUnregisteredPaseliPayments(
  transactions: readonly PaseliTransaction[],
  registeredIds: ReadonlySet<number>,
  oldestDate: string,
): PaseliTransaction[] {
  return transactions.filter(
    (transaction) =>
      transaction.kind === "payment" &&
      transaction.date >= oldestDate &&
      !registeredIds.has(transaction.id),
  );
}

function paymentKey(payment: Pick<PaseliTransaction, "date" | "amount" | "description">): string {
  return JSON.stringify([
    payment.date,
    payment.amount,
    normalizePaseliDescription(payment.description),
  ]);
}

export function groupPaseliPayments(payments: readonly PaseliTransaction[]): PaseliPaymentGroup[] {
  const groups = new Map<string, PaseliTransaction[]>();
  for (const payment of payments) {
    const key = paymentKey(payment);
    const group = groups.get(key) ?? [];
    group.push(payment);
    groups.set(key, group);
  }

  return [...groups.entries()].map(([key, groupedPayments]) => ({
    key,
    payments: groupedPayments.toSorted((left, right) => left.id - right.id),
  }));
}

export function isMatchingPaseliExpense(
  item: CashFlowItem,
  payment: Pick<PaseliTransaction, "date" | "amount" | "description">,
): boolean {
  return (
    item.type === "expense" &&
    !item.isTransfer &&
    item.date === payment.date &&
    item.amount === payment.amount &&
    normalizePaseliDescription(item.description) === normalizePaseliDescription(payment.description)
  );
}

function isMatchingPaseliExpenseDateAndAmount(
  item: CashFlowItem,
  payment: Pick<PaseliTransaction, "date" | "amount">,
): boolean {
  return (
    item.type === "expense" &&
    !item.isTransfer &&
    item.date === payment.date &&
    item.amount === payment.amount
  );
}

function paymentDateAmountKey(payment: Pick<PaseliTransaction, "date" | "amount">): string {
  return JSON.stringify([payment.date, payment.amount]);
}

export function planPaseliRegistrations(
  payments: readonly PaseliTransaction[],
  existingItems: readonly CashFlowItem[],
  recordedMoneyForwardIds: ReadonlySet<string>,
): PaseliRegistrationPlan {
  const mappings: ConfirmedPaseliPaymentMapping[] = [];
  const registrations: PaseliTransaction[] = [];
  const assignedMoneyForwardIds = new Set(recordedMoneyForwardIds);

  for (const group of groupPaseliPayments(payments)) {
    const reference = group.payments[0];
    if (!reference) continue;

    const matches = existingItems
      .filter(
        (item) =>
          !assignedMoneyForwardIds.has(item.mfId) && isMatchingPaseliExpense(item, reference),
      )
      .toSorted((left, right) => left.mfId.localeCompare(right.mfId));
    const matchedPayments = group.payments.slice(0, matches.length);

    for (const [index, payment] of matchedPayments.entries()) {
      const item = matches[index];
      if (!item) continue;
      mappings.push({
        crawlersTransactionId: payment.id,
        moneyForwardTransactionId: item.mfId,
        paymentDate: payment.date,
        paymentDescription: payment.description,
        paymentAmount: payment.amount,
      });
      assignedMoneyForwardIds.add(item.mfId);
    }

    registrations.push(...group.payments.slice(matches.length));
  }

  return { mappings, registrations };
}

export function planAwaitingConfirmationRecovery(
  payments: readonly PaseliTransaction[],
  existingItems: readonly CashFlowItem[],
  recordedMoneyForwardIds: ReadonlySet<string>,
): AwaitingConfirmationRecoveryPlan {
  const exactPlan = planPaseliRegistrations(payments, existingItems, recordedMoneyForwardIds);
  const mappings = [...exactPlan.mappings];
  const assignedMoneyForwardIds = new Set([
    ...recordedMoneyForwardIds,
    ...mappings.map((mapping) => mapping.moneyForwardTransactionId),
  ]);
  const unresolvedGroups = new Map<string, PaseliTransaction[]>();
  for (const payment of exactPlan.registrations) {
    const key = paymentDateAmountKey(payment);
    const group = unresolvedGroups.get(key) ?? [];
    group.push(payment);
    unresolvedGroups.set(key, group);
  }

  const unresolved: PaseliTransaction[] = [];
  for (const paymentsInGroup of unresolvedGroups.values()) {
    const reference = paymentsInGroup[0];
    if (!reference) continue;
    const amountAndDateMatches = existingItems
      .filter(
        (item) =>
          !assignedMoneyForwardIds.has(item.mfId) &&
          isMatchingPaseliExpenseDateAndAmount(item, reference),
      )
      .toSorted((left, right) => left.mfId.localeCompare(right.mfId));

    if (amountAndDateMatches.length !== paymentsInGroup.length) {
      unresolved.push(...paymentsInGroup);
      continue;
    }
    for (const [index, payment] of paymentsInGroup.entries()) {
      const item = amountAndDateMatches[index];
      if (!item) continue;
      mappings.push({
        crawlersTransactionId: payment.id,
        moneyForwardTransactionId: item.mfId,
        paymentDate: payment.date,
        paymentDescription: payment.description,
        paymentAmount: payment.amount,
      });
      assignedMoneyForwardIds.add(item.mfId);
    }
  }

  return { mappings, unresolved };
}

export function findNewPaseliPaymentRow(
  previousMoneyForwardIds: ReadonlySet<string>,
  existingItems: readonly CashFlowItem[],
  payment: Pick<PaseliTransaction, "id" | "date" | "amount">,
  month: string,
): string {
  const matches = existingItems.filter(
    (item) =>
      !previousMoneyForwardIds.has(item.mfId) &&
      isMatchingPaseliExpenseDateAndAmount(item, payment),
  );

  if (matches.length !== 1 || !matches[0]) {
    throw new Error(
      `PASELI payment confirmation failed for accounting month ${month} (crawlers transaction ID: ${payment.id}, matching rows: ${matches.length}).`,
    );
  }
  return matches[0].mfId;
}
