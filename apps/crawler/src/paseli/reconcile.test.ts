import type { CashFlowItem } from "@mf-dashboard/db/types";
import { describe, expect, test } from "vitest";
import type { PaseliTransaction } from "./api.js";
import {
  groupPaseliPayments,
  isMatchingPaseliExpense,
  normalizePaseliDescription,
  planPaseliRegistrations,
  selectPendingPaseliPayments,
  verifyPaseliPaymentMappings,
} from "./reconcile.js";

function payment(id: number, options: Partial<PaseliTransaction> = {}): PaseliTransaction {
  return {
    id,
    date: "2025-02-12",
    kind: "payment",
    description: "Service A",
    amount: 120,
    ...options,
  };
}

function cashFlowItem(mfId: string, options: Partial<CashFlowItem> = {}): CashFlowItem {
  return {
    mfId,
    date: "2025-02-12",
    category: "Category A",
    subCategory: "Subcategory A",
    description: "Service A",
    amount: 120,
    type: "expense",
    isTransfer: false,
    isExcludedFromCalculation: false,
    ...options,
  };
}

describe("PASELI payment reconciliation", () => {
  test("ignores charges, old payments, and IDs that are already recorded", () => {
    const result = selectPendingPaseliPayments(
      [payment(1), payment(2, { kind: "charge" }), payment(3, { date: "2024-12-31" }), payment(4)],
      new Set([1]),
      "2025-01-01",
    );

    expect(result.map(({ id }) => id)).toEqual([4]);
  });

  test("uses NFKC and ignores whitespace when matching descriptions", () => {
    expect(normalizePaseliDescription(" Ｓｅｒｖｉｃｅ　A \t B ")).toBe("ServiceAB");
    expect(
      isMatchingPaseliExpense(
        cashFlowItem("mf-a", { description: "Ｓｅｒｖｉｃｅ　A" }),
        payment(1, { description: "Service A" }),
      ),
    ).toBe(true);
  });

  test("matches the specified fields regardless of the account name", () => {
    expect(
      isMatchingPaseliExpense(cashFlowItem("mf-a", { accountName: "Account A" }), payment(1)),
    ).toBe(true);
  });

  test("does not match income or transfer rows", () => {
    const source = payment(1);

    expect(isMatchingPaseliExpense(cashFlowItem("mf-a", { type: "income" }), source)).toBe(false);
    expect(isMatchingPaseliExpense(cashFlowItem("mf-b", { type: "transfer" }), source)).toBe(false);
    expect(isMatchingPaseliExpense(cashFlowItem("mf-c", { isTransfer: true }), source)).toBe(false);
  });

  test("registers only the shortfall for identical source payments", () => {
    const result = planPaseliRegistrations(
      [payment(1), payment(2), payment(3)],
      [cashFlowItem("mf-a")],
      new Set(),
    );

    expect(result.groups).toHaveLength(1);
    expect(result.registrations.map(({ id }) => id)).toEqual([2, 3]);
  });

  test("ignores rows already linked to recorded source IDs", () => {
    const result = planPaseliRegistrations(
      [payment(2)],
      [cashFlowItem("mf-a"), cashFlowItem("mf-b")],
      new Set(["mf-a"]),
    );

    expect(result.registrations).toEqual([]);
  });

  test("maps identical payments to distinct Money Forward rows after count verification", () => {
    const groups = groupPaseliPayments([payment(1), payment(2)]);
    const mappings = verifyPaseliPaymentMappings(
      groups,
      [cashFlowItem("mf-b"), cashFlowItem("mf-a")],
      new Set(),
      "2025-02",
    );

    expect(mappings).toEqual([
      { crawlersTransactionId: 1, moneyForwardTransactionId: "mf-a" },
      { crawlersTransactionId: 2, moneyForwardTransactionId: "mf-b" },
    ]);
  });

  test("fails count verification without exposing transaction details", () => {
    expect(() =>
      verifyPaseliPaymentMappings(groupPaseliPayments([payment(1)]), [], new Set(), "2025-02"),
    ).toThrow(/^PASELI payment count verification failed for accounting month 2025-02\.$/);
  });
});
