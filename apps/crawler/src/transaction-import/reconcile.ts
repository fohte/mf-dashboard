import type { ImportedPaymentMapping } from "@mf-dashboard/db/repository/imported-payments";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { ImportedTransaction } from "./api.js";

export interface ImportedPaymentGroup {
  key: string;
  payments: ImportedTransaction[];
}

export interface ImportedRegistrationPlan {
  mappings: ConfirmedImportedPaymentMapping[];
  registrations: ImportedTransaction[];
}

interface ConfirmedImportedPaymentMapping extends ImportedPaymentMapping {
  moneyForwardTransactionId: string;
}

export function normalizeImportedDescription(description: string): string {
  return description.normalize("NFKC").replace(/\s+/gu, "");
}

export function selectUnregisteredImportedPayments(
  transactions: readonly ImportedTransaction[],
  registeredIds: ReadonlySet<number>,
  oldestDate: string,
): ImportedTransaction[] {
  return transactions.filter(
    (transaction) =>
      transaction.kind === "payment" &&
      transaction.date >= oldestDate &&
      !registeredIds.has(transaction.id),
  );
}

function paymentKey(payment: Pick<ImportedTransaction, "date" | "amount" | "description">): string {
  return JSON.stringify([
    payment.date,
    payment.amount,
    normalizeImportedDescription(payment.description),
  ]);
}

export function groupImportedPayments(
  payments: readonly ImportedTransaction[],
): ImportedPaymentGroup[] {
  const groups = new Map<string, ImportedTransaction[]>();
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

export function isMatchingImportedExpense(
  item: CashFlowItem,
  payment: Pick<ImportedTransaction, "date" | "amount" | "description">,
): boolean {
  return (
    item.type === "expense" &&
    !item.isTransfer &&
    item.date === payment.date &&
    item.amount === payment.amount &&
    normalizeImportedDescription(item.description) ===
      normalizeImportedDescription(payment.description)
  );
}

function isMatchingImportedExpenseDateAndAmount(
  item: CashFlowItem,
  payment: Pick<ImportedTransaction, "date" | "amount">,
): boolean {
  return (
    item.type === "expense" &&
    !item.isTransfer &&
    item.date === payment.date &&
    item.amount === payment.amount
  );
}

export function planImportedRegistrations(
  payments: readonly ImportedTransaction[],
  existingItems: readonly CashFlowItem[],
  recordedMoneyForwardIds: ReadonlySet<string>,
): ImportedRegistrationPlan {
  const mappings: ConfirmedImportedPaymentMapping[] = [];
  const registrations: ImportedTransaction[] = [];
  const assignedMoneyForwardIds = new Set(recordedMoneyForwardIds);

  for (const group of groupImportedPayments(payments)) {
    const reference = group.payments[0];
    if (!reference) continue;

    const matches = existingItems
      .filter(
        (item) =>
          !assignedMoneyForwardIds.has(item.mfId) && isMatchingImportedExpense(item, reference),
      )
      .toSorted((left, right) => left.mfId.localeCompare(right.mfId));
    const matchedPayments = group.payments.slice(0, matches.length);

    for (const [index, payment] of matchedPayments.entries()) {
      const item = matches[index];
      if (!item) continue;
      mappings.push({
        sourceTransactionId: payment.id,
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

export function findNewImportedPaymentRow(
  previousMoneyForwardIds: ReadonlySet<string>,
  existingItems: readonly CashFlowItem[],
  payment: Pick<ImportedTransaction, "id" | "date" | "amount">,
  month: string,
): string {
  const matches = existingItems.filter(
    (item) =>
      !previousMoneyForwardIds.has(item.mfId) &&
      isMatchingImportedExpenseDateAndAmount(item, payment),
  );

  if (matches.length !== 1 || !matches[0]) {
    throw new Error(
      `source payment confirmation failed for accounting month ${month} (${matches.length} matching rows).`,
    );
  }
  return matches[0].mfId;
}
