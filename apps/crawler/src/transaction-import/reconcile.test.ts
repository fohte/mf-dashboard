import type { ManualExpense } from "@mf-dashboard/db/repository/manual-expenses";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import { describe, expect, test } from "vitest";
import type { ImportedTransaction } from "./api.js";
import {
  findForeignManualExpenseIds,
  findNewImportedPaymentRow,
  groupImportedPayments,
  isMatchingImportedExpense,
  normalizeImportedDescription,
  planImportedRegistrations,
  selectUnregisteredImportedPayments,
} from "./reconcile.js";

function payment(id: number, options: Partial<ImportedTransaction> = {}): ImportedTransaction {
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

describe("source payment reconciliation", () => {
  test("ignores charges, old payments, and IDs that are already recorded", () => {
    const result = selectUnregisteredImportedPayments(
      [payment(1), payment(2, { kind: "charge" }), payment(3, { date: "2024-12-31" }), payment(4)],
      new Set([1]),
      "2025-01-01",
    );

    expect(result.map(({ id }) => id)).toEqual([4]);
  });

  test("uses NFKC and ignores whitespace when matching descriptions", () => {
    expect(normalizeImportedDescription(" Ｓｅｒｖｉｃｅ　A \t B ")).toBe("ServiceAB");
    expect(
      isMatchingImportedExpense(
        cashFlowItem("mf-a", { description: "Ｓｅｒｖｉｃｅ　A" }),
        payment(1, { description: "Service A" }),
      ),
    ).toBe(true);
  });

  test("matches the specified fields regardless of the account name", () => {
    expect(
      isMatchingImportedExpense(cashFlowItem("mf-a", { accountName: "Account A" }), payment(1)),
    ).toBe(true);
  });

  test("does not match income or transfer rows", () => {
    const source = payment(1);

    expect(isMatchingImportedExpense(cashFlowItem("mf-a", { type: "income" }), source)).toBe(false);
    expect(isMatchingImportedExpense(cashFlowItem("mf-b", { type: "transfer" }), source)).toBe(
      false,
    );
    expect(isMatchingImportedExpense(cashFlowItem("mf-c", { isTransfer: true }), source)).toBe(
      false,
    );
  });

  test("maps existing rows to source payments and registers only the shortfall", () => {
    const result = planImportedRegistrations(
      [payment(1), payment(2), payment(3)],
      [cashFlowItem("mf-a")],
      new Set(),
    );

    expect(result.mappings).toEqual([
      {
        sourceTransactionId: 1,
        moneyForwardTransactionId: "mf-a",
        paymentDate: "2025-02-12",
        paymentDescription: "Service A",
        paymentAmount: 120,
      },
    ]);
    expect(result.registrations.map(({ id }) => id)).toEqual([2, 3]);
  });

  test("maps only the required number of matching rows and ignores excess rows", () => {
    const result = planImportedRegistrations(
      [payment(1), payment(2)],
      [cashFlowItem("mf-c"), cashFlowItem("mf-a"), cashFlowItem("mf-b")],
      new Set(),
    );

    expect(result.mappings).toEqual([
      {
        sourceTransactionId: 1,
        moneyForwardTransactionId: "mf-a",
        paymentDate: "2025-02-12",
        paymentDescription: "Service A",
        paymentAmount: 120,
      },
      {
        sourceTransactionId: 2,
        moneyForwardTransactionId: "mf-b",
        paymentDate: "2025-02-12",
        paymentDescription: "Service A",
        paymentAmount: 120,
      },
    ]);
    expect(result.registrations).toEqual([]);
  });

  test("does not reuse a row already mapped to another source payment", () => {
    const result = planImportedRegistrations(
      [payment(2)],
      [cashFlowItem("mf-a"), cashFlowItem("mf-b")],
      new Set(["mf-a"]),
    );

    expect(result.mappings).toEqual([
      {
        sourceTransactionId: 2,
        moneyForwardTransactionId: "mf-b",
        paymentDate: "2025-02-12",
        paymentDescription: "Service A",
        paymentAmount: 120,
      },
    ]);
    expect(result.registrations).toEqual([]);
  });

  test("maps identical payments to distinct Money Forward rows", () => {
    const groups = groupImportedPayments([payment(1), payment(2)]);
    const result = planImportedRegistrations(
      groups.flatMap((group) => group.payments),
      [cashFlowItem("mf-b"), cashFlowItem("mf-a")],
      new Set(),
    );

    expect(result.mappings).toEqual([
      {
        sourceTransactionId: 1,
        moneyForwardTransactionId: "mf-a",
        paymentDate: "2025-02-12",
        paymentDescription: "Service A",
        paymentAmount: 120,
      },
      {
        sourceTransactionId: 2,
        moneyForwardTransactionId: "mf-b",
        paymentDate: "2025-02-12",
        paymentDescription: "Service A",
        paymentAmount: 120,
      },
    ]);
  });

  test("confirms a new expense by ID, date, and amount when Money Forward changed its content", () => {
    expect(
      findNewImportedPaymentRow(
        new Set(["mf-before"]),
        [cashFlowItem("mf-before"), cashFlowItem("mf-new", { description: "Changed text" })],
        payment(1),
        "2025-02",
      ),
    ).toBe("mf-new");
  });

  test("keeps a pending payment unresolved when only its date and amount match", () => {
    const result = planImportedRegistrations(
      [payment(1)],
      [cashFlowItem("mf-edited", { description: "Changed text" })],
      new Set(),
    );

    expect(result.mappings).toEqual([]);
    expect(result.registrations.map(({ id }) => id)).toEqual([1]);
  });

  test("does not guess when several unmatched rows share the pending date and amount", () => {
    const result = planImportedRegistrations(
      [payment(1)],
      [
        cashFlowItem("mf-a", { description: "Edited A" }),
        cashFlowItem("mf-b", { description: "Edited B" }),
      ],
      new Set(),
    );

    expect(result.mappings).toEqual([]);
    expect(result.registrations.map(({ id }) => id)).toEqual([1]);
  });

  test("fails verification unless exactly one new matching expense exists", () => {
    expect(() => findNewImportedPaymentRow(new Set(), [], payment(1), "2025-02")).toThrow(
      "source payment confirmation failed for accounting month 2025-02 (0 matching rows).",
    );
    expect(() =>
      findNewImportedPaymentRow(
        new Set(),
        [cashFlowItem("mf-a"), cashFlowItem("mf-b")],
        payment(1),
        "2025-02",
      ),
    ).toThrow("source payment confirmation failed for accounting month 2025-02 (2 matching rows).");
  });

  test.each([
    { description: "different amount", item: { amount: 999 } },
    { description: "different date", item: { date: "2025-02-13" } },
    { description: "income", item: { type: "income" as const } },
    { description: "transfer", item: { type: "transfer" as const } },
    { description: "transfer flag", item: { isTransfer: true } },
  ])("ignores a new expense candidate with $description", ({ item }) => {
    expect(() =>
      findNewImportedPaymentRow(new Set(), [cashFlowItem("mf-other", item)], payment(1), "2025-02"),
    ).toThrow(/0 matching rows/);
  });
});

function manualExpense(options: Partial<ManualExpense> = {}): ManualExpense {
  return {
    ...payment(1),
    requestId: "00000000-0000-4000-8000-000000000001",
    inputDate: null,
    source: "Wallet A",
    category: null,
    subCategory: null,
    allowDuplicate: false,
    status: "registered",
    reason: null,
    candidates: null,
    previousMfIds: [],
    mfId: "mf-manual",
    categoryStatus: "skipped",
    syncStatus: "synced",
    queuedAt: "",
    createdAt: "",
    updatedAt: "",
    ...options,
  } as ManualExpense;
}

describe("findForeignManualExpenseIds", () => {
  const items = [cashFlowItem("mf-old"), cashFlowItem("mf-manual")];
  const unconfirmed = { status: "unknown", mfId: null, previousMfIds: ["mf-old"] } as const;

  test.each([
    ["a row registered from another account", {}, ["mf-manual"]],
    ["a row registered from the import account", { source: " wallet b " }, []],
    ["the row of an unconfirmed send", unconfirmed, ["mf-manual"]],
    ["nothing for an expense that was never sent", { mfId: null, previousMfIds: null }, []],
  ])("claims %s", (_name, options, expected) => {
    const ids = findForeignManualExpenseIds(
      [manualExpense(options as Partial<ManualExpense>)],
      items,
      "Wallet B",
      new Set(),
    );

    expect([...ids]).toEqual(expected);
  });
});
