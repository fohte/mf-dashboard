import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { PaseliTransaction } from "./api.js";

export interface PaseliPaymentGroup {
  key: string;
  payments: PaseliTransaction[];
}

export interface PaseliRegistrationPlan {
  groups: PaseliPaymentGroup[];
  registrations: PaseliTransaction[];
  hasExcessMatches: boolean;
}

export interface PaseliPaymentMapping {
  crawlersTransactionId: number;
  moneyForwardTransactionId: string;
}

export function normalizePaseliDescription(description: string): string {
  return description.normalize("NFKC").replace(/\s+/gu, "");
}

export function selectPendingPaseliPayments(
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

export function planPaseliRegistrations(
  payments: readonly PaseliTransaction[],
  existingItems: readonly CashFlowItem[],
  recordedMoneyForwardIds: ReadonlySet<string>,
): PaseliRegistrationPlan {
  const groups = groupPaseliPayments(payments);
  const registrations: PaseliTransaction[] = [];
  let hasExcessMatches = false;

  for (const group of groups) {
    const reference = group.payments[0];
    if (!reference) continue;
    const existingCount = existingItems.filter(
      (item) => !recordedMoneyForwardIds.has(item.mfId) && isMatchingPaseliExpense(item, reference),
    ).length;
    if (existingCount > group.payments.length) hasExcessMatches = true;
    if (existingCount < group.payments.length) {
      registrations.push(...group.payments.slice(existingCount));
    }
  }

  return { groups, registrations, hasExcessMatches };
}

export function verifyPaseliPaymentMappings(
  groups: readonly PaseliPaymentGroup[],
  existingItems: readonly CashFlowItem[],
  recordedMoneyForwardIds: ReadonlySet<string>,
  month: string,
): PaseliPaymentMapping[] {
  const mappings: PaseliPaymentMapping[] = [];
  for (const group of groups) {
    const reference = group.payments[0];
    if (!reference) continue;
    const matches = existingItems
      .filter(
        (item) =>
          !recordedMoneyForwardIds.has(item.mfId) && isMatchingPaseliExpense(item, reference),
      )
      .toSorted((left, right) => left.mfId.localeCompare(right.mfId));

    if (matches.length !== group.payments.length) {
      throw new Error(`PASELI payment count verification failed for accounting month ${month}.`);
    }
    for (const [index, payment] of group.payments.entries()) {
      const item = matches[index];
      if (!item) {
        throw new Error(`PASELI payment count verification failed for accounting month ${month}.`);
      }
      mappings.push({
        crawlersTransactionId: payment.id,
        moneyForwardTransactionId: item.mfId,
      });
    }
  }
  return mappings;
}
