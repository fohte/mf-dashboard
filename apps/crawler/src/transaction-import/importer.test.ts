import type { ImportedPaymentMapping } from "@mf-dashboard/db/repository/imported-payments";
import type { ManualExpense } from "@mf-dashboard/db/repository/manual-expenses";
import type { ImportedChargeCandidateRow } from "@mf-dashboard/db/repository/transactions";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CashFlowPeriod } from "../scrapers/cash-flow-history.js";
import type { TransactionImportResult } from "./api.js";

const mocks = vi.hoisted(() => ({
  confirmImportedPaymentMapping:
    vi.fn<(db: object, id: number, moneyForwardId: string) => Promise<void>>(),
  fetchImportedTransactions:
    vi.fn<(baseUrl: string, from: string) => Promise<TransactionImportResult>>(),
  getDb: vi.fn<() => object>(),
  getManualExpenses: vi.fn<(db: object) => Promise<ManualExpense[]>>(),
  assertImportedAccountsAvailable: vi.fn<(...args: unknown[]) => Promise<void>>(),
  getImportedChargeCandidateRows:
    vi.fn<(db: object, from: string) => Promise<ImportedChargeCandidateRow[]>>(),
  getImportedPaymentMappings: vi.fn<(db: object) => Promise<ImportedPaymentMapping[]>>(),
  info: vi.fn<(message: string) => void>(),
  warn: vi.fn<(message: string) => void>(),
  createGroupScope: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  ensureCurrentCashFlowView: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  extractCashFlowFromPage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getImportedAccountHash: vi.fn<(...args: unknown[]) => Promise<string>>(),
  getImportedTransferAccountHash: vi.fn<(...args: unknown[]) => Promise<string>>(),
  isImportedTransferTarget: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  moveCashFlowPeriod: vi.fn<(...args: unknown[]) => Promise<CashFlowPeriod | null>>(),
  readDisplayedCashFlowPeriod: vi.fn<(...args: unknown[]) => Promise<CashFlowPeriod>>(),
  registerCashFlowRefetchMonth: vi.fn<(db: object, month: string) => Promise<void>>(),
  openImportedTransferEditor: vi.fn<(...args: unknown[]) => Promise<void>>(),
  readImportedChargeRowState: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  recordImportedPaymentMappings:
    vi.fn<(db: object, mappings: readonly ImportedPaymentMapping[]) => Promise<void>>(),
  submitImportedPayment: vi.fn<(...args: unknown[]) => Promise<void>>(),
  submitImportedTransferTarget: vi.fn<(...args: unknown[]) => Promise<void>>(),
  switchImportedChargeToTransfer: vi.fn<(...args: unknown[]) => Promise<void>>(),
  switchGroup: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock("@mf-dashboard/db", () => ({
  getDb: mocks.getDb,
}));
vi.mock("@mf-dashboard/db/repository/transactions", () => ({
  getImportedChargeCandidateRows: mocks.getImportedChargeCandidateRows,
  registerCashFlowRefetchMonth: mocks.registerCashFlowRefetchMonth,
}));
vi.mock("@mf-dashboard/db/repository/imported-payments", () => ({
  confirmImportedPaymentMapping: mocks.confirmImportedPaymentMapping,
  getImportedPaymentMappings: mocks.getImportedPaymentMappings,
  recordImportedPaymentMappings: mocks.recordImportedPaymentMappings,
}));
vi.mock("@mf-dashboard/db/repository/manual-expenses", () => ({
  getManualExpenses: mocks.getManualExpenses,
}));
vi.mock("../logger.js", () => ({ info: mocks.info, warn: mocks.warn }));
vi.mock("../scrapers/cash-flow-history.js", () => ({
  ensureCurrentCashFlowView: mocks.ensureCurrentCashFlowView,
  extractCashFlowFromPage: mocks.extractCashFlowFromPage,
  moveCashFlowPeriod: mocks.moveCashFlowPeriod,
  openCashFlowPage: async (target: { goto: () => Promise<unknown> }) => {
    await target.goto();
  },
  readDisplayedCashFlowPeriod: mocks.readDisplayedCashFlowPeriod,
}));
vi.mock("../scrapers/group.js", () => ({
  createGroupScope: mocks.createGroupScope,
  NO_GROUP_ID: "0",
  switchGroup: mocks.switchGroup,
}));
vi.mock("./api.js", () => ({
  fetchImportedTransactions: mocks.fetchImportedTransactions,
}));
vi.mock("./money-forward.js", () => ({
  assertImportedAccountsAvailable: mocks.assertImportedAccountsAvailable,
  getImportedAccountHash: mocks.getImportedAccountHash,
  getImportedTransferAccountHash: mocks.getImportedTransferAccountHash,
  isImportedTransferTarget: mocks.isImportedTransferTarget,
  openImportedTransferEditor: mocks.openImportedTransferEditor,
  readImportedChargeRowState: mocks.readImportedChargeRowState,
  submitImportedTransferTarget: mocks.submitImportedTransferTarget,
  submitImportedPayment: mocks.submitImportedPayment,
  switchImportedChargeToTransfer: mocks.switchImportedChargeToTransfer,
}));

import { getImportedHistoryRange, runImportedPaymentImport } from "./importer.js";

const goto = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const page = {
  goto,
  locator: vi.fn<(selector: string) => { waitFor: () => Promise<void> }>(() => ({
    waitFor: async () => undefined,
  })),
} as unknown as Page;
const periods: CashFlowPeriod[] = [
  { month: "2025-01", periodStart: "2024-12-16", periodEnd: "2025-01-15" },
  { month: "2025-02", periodStart: "2025-02-01", periodEnd: "2025-02-28" },
  { month: "2025-03", periodStart: "2025-03-01", periodEnd: "2025-03-31" },
];
let activePeriod = periods[2]!;
let serverItemsByMonth: Record<string, CashFlowItem[]> = {};
let displayedItemsByMonth: Record<string, CashFlowItem[]> = {};
let databaseMappings: ImportedPaymentMapping[] = [];
let events: string[] = [];
const dispose = vi.fn<() => Promise<void>>();

function payment(id: number, date: string, description = "Service A") {
  return { id, date, kind: "payment" as const, description, amount: 120 };
}

function mappingFor(source: ReturnType<typeof payment>, moneyForwardTransactionId: string | null) {
  return {
    sourceTransactionId: source.id,
    moneyForwardTransactionId,
    paymentDate: source.date,
    paymentDescription: source.description,
    paymentAmount: source.amount,
  };
}

function chargeCandidate(
  overrides: Partial<ImportedChargeCandidateRow> = {},
): ImportedChargeCandidateRow {
  return {
    mfId: "mf-charge-a",
    date: "2025-03-12",
    description: "Example Pay charge",
    type: "transfer",
    isTransfer: true,
    isExcludedFromCalculation: false,
    accountId: 1,
    accountName: "Card A",
    transferTargetAccountId: null,
    ...overrides,
  };
}

const unresolvedChargeState = {
  found: true,
  isManual: false,
  isExcluded: true,
  isTransfer: true,
  hasTransferTarget: false,
  canSwitchToTransfer: false,
};
const switchableChargeState = {
  ...unresolvedChargeState,
  isExcluded: false,
  isTransfer: false,
  canSwitchToTransfer: true,
};

function cashFlowItem(
  mfId: string,
  date: string,
  description = "Service A",
  amount = 120,
): CashFlowItem {
  return {
    mfId,
    date,
    category: "Category A",
    subCategory: "Subcategory A",
    description,
    amount,
    type: "expense",
    isTransfer: false,
    isExcludedFromCalculation: false,
  };
}

function setServerItems(month: string, items: CashFlowItem[]) {
  serverItemsByMonth[month] = items;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2025-03-31T12:00:00+09:00"));
  vi.clearAllMocks();
  activePeriod = periods[2]!;
  serverItemsByMonth = {};
  displayedItemsByMonth = {};
  databaseMappings = [];
  events = [];
  mocks.getDb.mockReturnValue({});
  mocks.getManualExpenses.mockResolvedValue([]);
  mocks.assertImportedAccountsAvailable.mockResolvedValue(undefined);
  mocks.getImportedChargeCandidateRows.mockResolvedValue([]);
  mocks.getImportedPaymentMappings.mockImplementation(async () => [...databaseMappings]);
  mocks.confirmImportedPaymentMapping.mockImplementation(async (_db, id, moneyForwardId) => {
    const mapping = databaseMappings.find((candidate) => candidate.sourceTransactionId === id);
    if (!mapping || mapping.moneyForwardTransactionId !== null) {
      throw new Error("pending mapping not found");
    }
    mapping.moneyForwardTransactionId = moneyForwardId;
    events.push(`confirm:${id}:${moneyForwardId}`);
  });
  dispose.mockResolvedValue(undefined);
  mocks.ensureCurrentCashFlowView.mockResolvedValue(activePeriod);
  mocks.readDisplayedCashFlowPeriod.mockImplementation(async () => activePeriod);
  mocks.moveCashFlowPeriod.mockImplementation(async (_page, direction) => {
    const currentIndex = periods.findIndex(({ month }) => month === activePeriod.month);
    const nextIndex = currentIndex + (direction === "next" ? 1 : -1);
    const nextPeriod = periods[nextIndex];
    if (!nextPeriod) return null;
    activePeriod = nextPeriod;
    displayedItemsByMonth[nextPeriod.month] = [...(serverItemsByMonth[nextPeriod.month] ?? [])];
    return activePeriod;
  });
  mocks.extractCashFlowFromPage.mockImplementation(async (_page, period) => {
    const requestedPeriod = period as CashFlowPeriod;
    return {
      month: requestedPeriod.month,
      items: displayedItemsByMonth[requestedPeriod.month] ?? [],
    };
  });
  mocks.createGroupScope.mockResolvedValue({
    originalGroup: { id: "group-a", name: "Group A", isCurrent: true },
    [Symbol.asyncDispose]: dispose,
  });
  mocks.registerCashFlowRefetchMonth.mockImplementation(async (_db, month) => {
    events.push(`refetch:${month}`);
  });
  mocks.getImportedAccountHash.mockResolvedValue("imported-account-hash");
  mocks.getImportedTransferAccountHash.mockResolvedValue("imported-transfer-account-hash");
  mocks.isImportedTransferTarget.mockResolvedValue(true);
  mocks.readImportedChargeRowState.mockResolvedValue({
    found: false,
    isManual: false,
    isExcluded: false,
    isTransfer: false,
    hasTransferTarget: false,
    canSwitchToTransfer: false,
  });
  mocks.submitImportedPayment.mockImplementation(async (_page, value) => {
    const submittedPayment = value as ReturnType<typeof payment>;
    events.push(`submit:${submittedPayment.id}`);
    const month = submittedPayment.date.slice(0, 7);
    setServerItems(month, [
      ...(serverItemsByMonth[month] ?? []),
      cashFlowItem(
        `mf-${submittedPayment.id}`,
        submittedPayment.date,
        submittedPayment.description,
      ),
    ]);
  });
  mocks.recordImportedPaymentMappings.mockImplementation(async (_db, mappings) => {
    for (const mapping of mappings) {
      if (
        databaseMappings.some(
          (candidate) => candidate.sourceTransactionId === mapping.sourceTransactionId,
        )
      ) {
        continue;
      }
      databaseMappings.push({ ...mapping });
      events.push(
        mapping.moneyForwardTransactionId === null
          ? `pending:${mapping.sourceTransactionId}`
          : `mapping:${mapping.sourceTransactionId}:${mapping.moneyForwardTransactionId}`,
      );
    }
  });
  goto.mockImplementation(async () => {
    events.push("goto");
    activePeriod = periods[2]!;
    displayedItemsByMonth = Object.fromEntries(
      Object.entries(serverItemsByMonth).map(([month, items]) => [month, [...items]]),
    );
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("getImportedHistoryRange", () => {
  test("starts at January of the previous calendar year", () => {
    expect(getImportedHistoryRange(new Date("2026-12-31T12:00:00+09:00"))).toEqual({
      from: "2025-01-01",
      months: 24,
    });
  });
});

describe("runImportedPaymentImport", () => {
  test("does nothing when TRANSACTION_IMPORT_URL is missing", async () => {
    await runImportedPaymentImport(page, null);

    expect(mocks.fetchImportedTransactions).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not touch Money Forward when the source returns no transactions", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      transactions: [],
      refreshError: null,
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.getImportedChargeCandidateRows).not.toHaveBeenCalled();
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not register anything when the source request fails", async () => {
    mocks.fetchImportedTransactions.mockRejectedValue(
      new Error("The transaction import endpoint returned an invalid response."),
    );

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "The transaction import endpoint returned an invalid response.",
    );

    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
  });

  test("does not open Money Forward when a source refresh failure has no saved transactions", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      transactions: [],
      refreshError: "Could not refresh source data. Check the source configuration and retry.",
    });

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Could not refresh source data. Check the source configuration and retry.",
    );

    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      "Could not refresh source data. Check the source configuration and retry.",
    );
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("imports saved payments and charges before reporting a source refresh failure", async () => {
    const errorMessage = "Could not refresh source data. Check the import source and retry.";
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      transactions: [payment(1, "2025-03-12"), { ...payment(2, "2025-03-13"), kind: "charge" }],
      refreshError: errorMessage,
    });
    mocks.warn.mockImplementation(() => events.push("crawl-warning"));

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      errorMessage,
    );

    expect(events[0]).toBe("crawl-warning");
    expect(events).toContain("submit:1");
    expect(events.indexOf("crawl-warning")).toBeLessThan(events.indexOf("submit:1"));
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-1")]);
    expect(mocks.getImportedChargeCandidateRows).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(errorMessage);
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("keeps a payment registration error after warning about a source refresh failure", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      transactions: [payment(1, "2025-03-12")],
      refreshError: "Could not refresh source data. Check the source configuration and retry.",
    });
    mocks.submitImportedPayment.mockRejectedValue(new Error("Could not submit a source payment."));

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Could not submit a source payment.",
    );

    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      "Could not refresh source data. Check the source configuration and retry.",
    );
    expect(mocks.getImportedChargeCandidateRows).not.toHaveBeenCalled();
  });

  test("keeps a charge import error after warning about a source refresh failure", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
      refreshError: "Could not refresh source data. Check the source configuration and retry.",
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([chargeCandidate()]);
    mocks.readImportedChargeRowState.mockRejectedValue(new Error("Could not read charge rows."));

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Could not read charge rows.",
    );

    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      "Could not refresh source data. Check the source configuration and retry.",
    );
    expect(mocks.createGroupScope).toHaveBeenCalledOnce();
  });

  test("does not open Money Forward when there are no unregistered payments", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [
        payment(1, "2025-02-12"),
        { ...payment(2, "2025-02-13", "Charge A"), kind: "charge" },
      ],
    });
    databaseMappings = [mappingFor(payment(1, "2025-02-12"), "mf-known")];

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.getDb).toHaveBeenCalledTimes(2);
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not open Money Forward when the charge candidate query is empty", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.getImportedChargeCandidateRows).toHaveBeenCalledOnce();
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not inspect or change charge candidates when payment registration fails", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12"), { ...payment(2, "2025-03-13"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([
      chargeCandidate({ type: "expense", isTransfer: false }),
    ]);
    mocks.submitImportedPayment.mockRejectedValue(new Error("Payment registration failed."));

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Payment registration failed.",
    );

    expect(mocks.getImportedChargeCandidateRows).not.toHaveBeenCalled();
    expect(mocks.switchImportedChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitImportedTransferTarget).not.toHaveBeenCalled();
  });

  test("checks transfer destination availability before changing unresolved transfers", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([chargeCandidate()]);
    mocks.readImportedChargeRowState.mockResolvedValue(unresolvedChargeState);
    mocks.getImportedTransferAccountHash.mockRejectedValue(
      new Error("Exactly one source transfer destination must be available."),
    );

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Exactly one source transfer destination must be available.",
    );

    expect(mocks.openImportedTransferEditor).toHaveBeenCalledOnce();
    expect(mocks.switchImportedChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitImportedTransferTarget).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  test.each([
    ["in the middle of a year", "2025-05-15T12:00:00+09:00", "2025-03-01"],
    ["in January", "2025-01-01T00:00:00+09:00", "2024-11-01"],
    ["in February", "2025-02-28T23:59:59+09:00", "2024-12-01"],
    ["at the end of a month", "2025-03-31T23:59:59+09:00", "2025-01-01"],
    ["at a month start in JST only", "2025-03-31T15:00:00Z", "2025-02-01"],
  ])("limits charge candidates to three calendar months %s", async (_label, now, from) => {
    vi.setSystemTime(new Date(now));
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2024-01-05"), kind: "charge" }],
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.getImportedChargeCandidateRows).toHaveBeenCalledExactlyOnceWith({}, from);
  });

  test("starts charge candidates at the oldest source date inside the window", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.getImportedChargeCandidateRows).toHaveBeenCalledExactlyOnceWith({}, "2025-03-12");
  });

  test("does not look up charges older than the window on Money Forward", async () => {
    vi.setSystemTime(new Date("2025-04-15T12:00:00+09:00"));
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-01-05"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([
      chargeCandidate({ mfId: "mf-old", date: "2025-01-31" }),
      chargeCandidate({ mfId: "mf-recent", date: "2025-02-01" }),
    ]);

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.readImportedChargeRowState.mock.calls.map(([, mfId]) => mfId)).toEqual([
      "mf-recent",
    ]);
    // A single step back reaches February; January is never opened.
    expect(mocks.moveCashFlowPeriod).toHaveBeenCalledOnce();
  });

  test("switches a charge, sets its transfer target, and queues its accounting month", async () => {
    const candidate = chargeCandidate({
      type: "expense",
      isTransfer: false,
    });
    const states = new Map([[candidate.mfId, switchableChargeState]]);
    let activeTransferId = "";
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([candidate]);
    mocks.assertImportedAccountsAvailable.mockImplementation(async () => {
      events.push("account-check");
    });
    mocks.readImportedChargeRowState.mockImplementation(async (_page, mfId) => {
      return states.get(mfId as string);
    });
    mocks.switchImportedChargeToTransfer.mockImplementation(async (_page, mfId) => {
      events.push(`switch:${mfId as string}`);
      states.set(mfId as string, unresolvedChargeState);
    });
    mocks.openImportedTransferEditor.mockImplementation(async (_page, mfId) => {
      activeTransferId = mfId as string;
    });
    mocks.submitImportedTransferTarget.mockImplementation(async () => {
      states.set(activeTransferId, { ...unresolvedChargeState, hasTransferTarget: true });
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-03");
    expect(events.indexOf("refetch:2025-03")).toBeLessThan(events.indexOf("account-check"));
    expect(events.indexOf("account-check")).toBeLessThan(
      events.indexOf(`switch:${candidate.mfId}`),
    );
    expect(mocks.switchImportedChargeToTransfer).toHaveBeenCalledOnce();
    expect(mocks.submitImportedTransferTarget).toHaveBeenCalledOnce();
    expect(mocks.isImportedTransferTarget).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("preflights source and destination accounts before changing an expense row", async () => {
    const candidate = chargeCandidate({ type: "expense", isTransfer: false });
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([candidate]);
    mocks.readImportedChargeRowState.mockResolvedValue(switchableChargeState);
    mocks.assertImportedAccountsAvailable.mockRejectedValue(
      new Error("Exactly one source transfer destination must be available."),
    );

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Exactly one source transfer destination must be available.",
    );

    expect(mocks.assertImportedAccountsAvailable).toHaveBeenCalledWith(page, "Example Pay");
    expect(mocks.switchImportedChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitImportedTransferTarget).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("queues a resolved database expense month but skips resolved transfer and manual months", async () => {
    const databaseExpense = chargeCandidate({
      mfId: "mf-expense",
      date: "2025-03-12",
      type: "expense",
      isTransfer: false,
    });
    const databaseTransfer = chargeCandidate({
      mfId: "mf-transfer",
      date: "2025-01-12",
      type: "transfer",
      isTransfer: true,
      accountId: null,
      transferTargetAccountId: 2,
    });
    const manualRow = chargeCandidate({
      mfId: "mf-manual",
      date: "2025-02-12",
      type: "expense",
      isTransfer: false,
    });
    const resolvedTransferState = {
      ...unresolvedChargeState,
      isExcluded: true,
      hasTransferTarget: true,
    };
    const states = new Map([
      [databaseExpense.mfId, resolvedTransferState],
      [databaseTransfer.mfId, resolvedTransferState],
      [
        manualRow.mfId,
        {
          ...switchableChargeState,
          isManual: true,
        },
      ],
    ]);
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-01-05"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([
      databaseExpense,
      databaseTransfer,
      manualRow,
    ]);
    mocks.readImportedChargeRowState.mockImplementation(async (_page, mfId) =>
      states.get(mfId as string),
    );

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.registerCashFlowRefetchMonth.mock.calls.map(([, month]) => month)).toEqual([
      "2025-03",
    ]);
    expect(mocks.switchImportedChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitImportedTransferTarget).not.toHaveBeenCalled();
  });

  test("queues the month of a candidate row missing from the screen", async () => {
    const candidate = chargeCandidate({ type: "expense", isTransfer: false });
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([candidate]);
    mocks.readImportedChargeRowState.mockResolvedValue({
      ...switchableChargeState,
      found: false,
      canSwitchToTransfer: false,
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-03");
    expect(mocks.switchImportedChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitImportedTransferTarget).not.toHaveBeenCalled();
  });

  test("waits between changing two charge rows", async () => {
    const first = chargeCandidate({ mfId: "mf-charge-a", type: "expense", isTransfer: false });
    const second = chargeCandidate({ mfId: "mf-charge-b", type: "expense", isTransfer: false });
    const unresolvedStates = new Map([
      [first.mfId, switchableChargeState],
      [second.mfId, switchableChargeState],
    ]);
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    let activeTransferId = "";
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([first, second]);
    mocks.readImportedChargeRowState.mockImplementation(async (_page, mfId) =>
      unresolvedStates.get(mfId as string),
    );
    mocks.switchImportedChargeToTransfer.mockImplementation(async (_page, mfId) => {
      unresolvedStates.set(mfId as string, unresolvedChargeState);
    });
    mocks.openImportedTransferEditor.mockImplementation(async (_page, mfId) => {
      activeTransferId = mfId as string;
    });
    mocks.submitImportedTransferTarget.mockImplementation(async () => {
      unresolvedStates.set(activeTransferId, {
        ...unresolvedChargeState,
        hasTransferTarget: true,
      });
    });

    await runImportedPaymentImport(page, "http://source.example");

    const switchOrders = mocks.switchImportedChargeToTransfer.mock.invocationCallOrder;
    expect(switchOrders).toHaveLength(2);
    expect(
      timerSpy.mock.invocationCallOrder.some(
        (order) => order > switchOrders[0]! && order < switchOrders[1]!,
      ),
    ).toBe(true);
    expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
  });

  test("does not set a destination or continue after the type switch fails verification", async () => {
    const first = chargeCandidate({ type: "expense", isTransfer: false });
    const second = chargeCandidate({ mfId: "mf-charge-b", type: "expense", isTransfer: false });
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([first, second]);
    mocks.readImportedChargeRowState.mockResolvedValue(switchableChargeState);

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Money Forward did not switch a source charge to an unresolved transfer.",
    );

    expect(mocks.switchImportedChargeToTransfer).toHaveBeenCalledOnce();
    expect(mocks.submitImportedTransferTarget).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("stops after a transfer destination fails verification", async () => {
    const first = chargeCandidate();
    const second = chargeCandidate({ mfId: "mf-charge-b" });
    const resolvedState = { ...unresolvedChargeState, hasTransferTarget: true };
    const states = new Map([
      [first.mfId, unresolvedChargeState],
      [second.mfId, unresolvedChargeState],
    ]);
    let activeTransferId = "";
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getImportedChargeCandidateRows.mockResolvedValue([first, second]);
    mocks.readImportedChargeRowState.mockImplementation(async (_page, mfId) => {
      return states.get(mfId as string);
    });
    mocks.openImportedTransferEditor.mockImplementation(async (_page, mfId) => {
      activeTransferId = mfId as string;
    });
    mocks.submitImportedTransferTarget.mockImplementation(async () => {
      states.set(activeTransferId, resolvedState);
    });
    mocks.isImportedTransferTarget.mockResolvedValue(false);

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Money Forward did not save the source transfer destination.",
    );

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-03");
    expect(mocks.submitImportedTransferTarget).toHaveBeenCalledOnce();
    expect(mocks.openImportedTransferEditor.mock.calls.map(([, mfId]) => mfId)).toEqual([
      first.mfId,
      first.mfId,
    ]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("does not switch groups when the original group cannot be read", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.createGroupScope.mockResolvedValueOnce({
      originalGroup: null,
      [Symbol.asyncDispose]: dispose,
    });

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Could not read the original Money Forward group selection.",
    );

    expect(mocks.switchGroup).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("queues every affected month, then submits, reloads, verifies, and records each payment", async () => {
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-02-12"), payment(2, "2025-03-12")],
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(events.slice(1, 3)).toEqual(["refetch:2025-02", "refetch:2025-03"]);
    expect(events).toEqual([
      "goto",
      "refetch:2025-02",
      "refetch:2025-03",
      "submit:1",
      "pending:1",
      "goto",
      "confirm:1:mf-1",
      "submit:2",
      "pending:2",
      "goto",
      "confirm:2:mf-2",
    ]);
    expect(mocks.recordImportedPaymentMappings).toHaveBeenCalledTimes(2);
    expect(databaseMappings).toEqual([
      mappingFor(payment(1, "2025-02-12"), "mf-1"),
      mappingFor(payment(2, "2025-03-12"), "mf-2"),
    ]);
    expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("fails if accounting period navigation reverses direction", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-02-12")],
    });
    mocks.readDisplayedCashFlowPeriod
      .mockResolvedValueOnce(periods[2]!)
      .mockImplementationOnce(async () => {
        activePeriod = periods[2]!;
        return activePeriod;
      });
    mocks.moveCashFlowPeriod
      .mockImplementationOnce(async () => {
        activePeriod = periods[1]!;
        return activePeriod;
      })
      .mockImplementationOnce(async () => {
        activePeriod = periods[0]!;
        return activePeriod;
      });

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Could not open Money Forward accounting month 2025-02.",
    );

    expect(mocks.moveCashFlowPeriod.mock.calls.map(([, direction]) => direction)).toEqual([
      "previous",
      "previous",
    ]);
    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
  });

  test("does not submit anything when a payment month cannot be reached", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12"), payment(2, "2025-01-05")],
    });
    mocks.moveCashFlowPeriod.mockResolvedValue(null);

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Could not map all source payments to available Money Forward accounting months.",
    );

    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
    expect(databaseMappings).toEqual([]);
  });

  test("includes an accounting period that starts before the January history boundary", async () => {
    vi.setSystemTime(new Date("2026-12-31T12:00:00+09:00"));
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-01-05")],
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-01");
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-01-05"), "mf-1")]);
  });

  test("keeps an accepted but unconfirmed mapping when the reloaded page has no new row", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitImportedPayment.mockImplementation(async () => {
      events.push("submit:1");
    });

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      /^source payment confirmation failed for accounting month 2025-03 \(0 matching rows\)\.$/,
    );

    expect(events.slice(-3)).toEqual(["submit:1", "pending:1", "goto"]);
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), null)]);
    expect(mocks.confirmImportedPaymentMapping).not.toHaveBeenCalled();
  });

  test("recovers a pending mapping from a matching row on the next run", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    databaseMappings = [mappingFor(payment(1, "2025-03-12"), null)];
    setServerItems("2025-03", [cashFlowItem("mf-recovered", "2025-03-12")]);

    await runImportedPaymentImport(page, "http://source.example");

    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-recovered")]);
    expect(events).toEqual(["goto", "refetch:2025-03", "confirm:1:mf-recovered"]);
    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
  });

  test("does not recover a pending payment from one row with different content", async () => {
    const pendingPayment = payment(1, "2025-03-12");
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [pendingPayment],
    });
    databaseMappings = [mappingFor(pendingPayment, null)];
    setServerItems("2025-03", [
      cashFlowItem("mf-unrelated", pendingPayment.date, "Different expense"),
    ]);

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "1 source payment(s) are awaiting confirmation for Money Forward accounting month 2025-03. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.",
    );

    expect(databaseMappings).toEqual([mappingFor(pendingPayment, null)]);
    expect(mocks.confirmImportedPaymentMapping).not.toHaveBeenCalled();
    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
  });

  test("does not submit again when a pending row is still absent", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    databaseMappings = [mappingFor(payment(1, "2025-03-12"), null)];

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "1 source payment(s) are awaiting confirmation for Money Forward accounting month 2025-03. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.",
    );

    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), null)]);
  });

  test("confirms by date and amount when Money Forward changes the saved content", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitImportedPayment.mockImplementation(async (_page, value) => {
      const submitted = value as ReturnType<typeof payment>;
      setServerItems("2025-03", [cashFlowItem("mf-changed", submitted.date, "Edited content")]);
      events.push(`submit:${submitted.id}`);
    });

    await runImportedPaymentImport(page, "http://source.example");

    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-changed")]);
  });

  test.each([
    { source: "Another Wallet", mappedId: "mf-1", sends: 1 },
    { source: "Example Pay", mappedId: "mf-manual", sends: 0 },
  ])(
    "matches a manual expense paid from $source with $sends new submission(s)",
    async ({ source, mappedId, sends }) => {
      mocks.fetchImportedTransactions.mockResolvedValue({
        account: "Example Pay",
        refreshError: null,
        transactions: [payment(1, "2025-03-12")],
      });
      mocks.getManualExpenses.mockResolvedValue([{ source, mfId: "mf-manual" } as ManualExpense]);
      setServerItems("2025-03", [cashFlowItem("mf-manual", "2025-03-12")]);

      await runImportedPaymentImport(page, "http://source.example");

      expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), mappedId)]);
      expect(mocks.submitImportedPayment).toHaveBeenCalledTimes(sends);
    },
  );

  test("recovers a payment whose row an unconfirmed manual expense also matches", async () => {
    const awaiting = payment(1, "2025-03-12");
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [awaiting],
    });
    databaseMappings = [mappingFor(awaiting, null)];
    mocks.getManualExpenses.mockResolvedValue([
      {
        source: "Another Wallet",
        mfId: null,
        previousMfIds: [],
        date: awaiting.date,
        amount: awaiting.amount,
        description: awaiting.description,
      } as unknown as ManualExpense,
    ]);
    setServerItems("2025-03", [
      { ...cashFlowItem("mf-existing", awaiting.date), accountName: "Example Pay" },
    ]);

    await runImportedPaymentImport(page, "http://source.example");

    expect(databaseMappings).toEqual([mappingFor(awaiting, "mf-existing")]);
    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
  });

  test("leaves the row of a manual source whose name contains the imported account", async () => {
    const imported = payment(1, "2025-03-12");
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [imported],
    });
    mocks.getManualExpenses.mockResolvedValue([
      {
        source: "Example Pay Card",
        mfId: null,
        previousMfIds: [],
        date: imported.date,
        amount: imported.amount,
        description: imported.description,
      } as unknown as ManualExpense,
    ]);
    setServerItems("2025-03", [
      { ...cashFlowItem("mf-manual", imported.date), accountName: "Example Pay Card" },
    ]);

    await runImportedPaymentImport(page, "http://source.example");

    expect(databaseMappings).toEqual([mappingFor(imported, "mf-1")]);
    expect(mocks.submitImportedPayment).toHaveBeenCalledOnce();
  });

  test("maps only the required number when matching rows are in excess", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    setServerItems("2025-03", [
      cashFlowItem("mf-extra-b", "2025-03-12"),
      cashFlowItem("mf-extra-a", "2025-03-12"),
    ]);

    await runImportedPaymentImport(page, "http://source.example");

    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-extra-a")]);
    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
    expect(mocks.registerCashFlowRefetchMonth).not.toHaveBeenCalled();
  });

  test("does not reuse a row recovered for an awaiting payment as an unregistered payment match", async () => {
    const firstPayment = payment(1, "2025-03-12");
    const secondPayment = payment(2, "2025-03-12");
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [firstPayment, secondPayment],
    });
    databaseMappings = [mappingFor(firstPayment, null)];
    setServerItems("2025-03", [cashFlowItem("mf-existing", "2025-03-12")]);

    await runImportedPaymentImport(page, "http://source.example");

    expect(databaseMappings).toEqual([
      mappingFor(firstPayment, "mf-existing"),
      mappingFor(secondPayment, "mf-2"),
    ]);
    expect(mocks.submitImportedPayment).toHaveBeenCalledTimes(1);
    expect(mocks.submitImportedPayment).toHaveBeenCalledWith(
      page,
      secondPayment,
      "imported-account-hash",
    );
  });

  test("uses stored pending details when crawler history no longer includes the payment", async () => {
    const awaitingPayment = payment(1, "2025-03-12");
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(2, "2025-03-13")],
    });
    databaseMappings = [mappingFor(awaitingPayment, null)];

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "1 source payment(s) are awaiting confirmation for Money Forward accounting month 2025-03. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.",
    );

    expect(mocks.submitImportedPayment).not.toHaveBeenCalled();
  });

  test("does not let an out-of-range pending payment block current payments", async () => {
    vi.setSystemTime(new Date("2026-12-31T12:00:00+09:00"));
    const oldPayment = payment(1, "2024-12-12");
    const currentPayment = payment(2, "2025-03-12");
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [currentPayment],
    });
    databaseMappings = [mappingFor(oldPayment, null)];

    await runImportedPaymentImport(page, "http://source.example");

    expect(mocks.submitImportedPayment).toHaveBeenCalledOnce();
    expect(mocks.submitImportedPayment).toHaveBeenCalledWith(
      page,
      currentPayment,
      "imported-account-hash",
    );
  });

  test("does not leave a pending mapping when Money Forward rejects the submission", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitImportedPayment.mockRejectedValue(
      new Error("Money Forward rejected a source payment (HTTP 500)."),
    );

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      "Money Forward rejected a source payment (HTTP 500).",
    );

    expect(databaseMappings).toEqual([]);
    expect(goto).toHaveBeenCalledTimes(1);
  });

  test("preserves the import error when restoring the group also fails", async () => {
    mocks.fetchImportedTransactions.mockResolvedValue({
      account: "Example Pay",
      refreshError: null,
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitImportedPayment.mockRejectedValue(new Error("Could not submit a source payment."));
    dispose.mockRejectedValue(new Error("private group details"));

    await expect(runImportedPaymentImport(page, "http://source.example")).rejects.toThrow(
      /^Could not submit a source payment\.$/,
    );

    expect(mocks.warn).toHaveBeenCalledWith(
      "Could not restore the original Money Forward group selection after transaction import failed.",
    );
    expect(databaseMappings).toEqual([]);
  });
});
