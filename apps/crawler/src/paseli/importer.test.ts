import type { PaseliPaymentMapping } from "@mf-dashboard/db/repository/paseli-payments";
import type { PaseliChargeCandidateRow } from "@mf-dashboard/db/repository/transactions";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CashFlowPeriod } from "../scrapers/cash-flow-history.js";
import type { PaseliCrawlResult } from "./api.js";

const mocks = vi.hoisted(() => ({
  confirmPaseliPaymentMapping:
    vi.fn<(db: object, id: number, moneyForwardId: string) => Promise<void>>(),
  crawlAndReadPaseliTransactions:
    vi.fn<(baseUrl: string, from: string) => Promise<PaseliCrawlResult>>(),
  getDb: vi.fn<() => object>(),
  assertPaseliAccountsAvailable: vi.fn<(...args: unknown[]) => Promise<void>>(),
  getPaseliChargeCandidateRows:
    vi.fn<(db: object, from: string) => Promise<PaseliChargeCandidateRow[]>>(),
  getPaseliPaymentMappings: vi.fn<(db: object) => Promise<PaseliPaymentMapping[]>>(),
  info: vi.fn<(message: string) => void>(),
  warn: vi.fn<(message: string) => void>(),
  createGroupScope: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  ensureCurrentCashFlowView: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  extractCashFlowFromPage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getPaseliAccountHash: vi.fn<(...args: unknown[]) => Promise<string>>(),
  getPaseliTransferAccountHash: vi.fn<(...args: unknown[]) => Promise<string>>(),
  isPaseliTransferTarget: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  moveCashFlowPeriod: vi.fn<(...args: unknown[]) => Promise<CashFlowPeriod | null>>(),
  readDisplayedCashFlowPeriod: vi.fn<(...args: unknown[]) => Promise<CashFlowPeriod>>(),
  registerCashFlowRefetchMonth: vi.fn<(db: object, month: string) => Promise<void>>(),
  openPaseliTransferEditor: vi.fn<(...args: unknown[]) => Promise<void>>(),
  readPaseliChargeRowState: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  recordPaseliPaymentMappings:
    vi.fn<(db: object, mappings: readonly PaseliPaymentMapping[]) => Promise<void>>(),
  submitPaseliPayment: vi.fn<(...args: unknown[]) => Promise<void>>(),
  submitPaseliTransferTarget: vi.fn<(...args: unknown[]) => Promise<void>>(),
  switchPaseliChargeToTransfer: vi.fn<(...args: unknown[]) => Promise<void>>(),
  switchGroup: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock("@mf-dashboard/db", () => ({
  getDb: mocks.getDb,
}));
vi.mock("@mf-dashboard/db/repository/transactions", () => ({
  getPaseliChargeCandidateRows: mocks.getPaseliChargeCandidateRows,
  registerCashFlowRefetchMonth: mocks.registerCashFlowRefetchMonth,
}));
vi.mock("@mf-dashboard/db/repository/paseli-payments", () => ({
  confirmPaseliPaymentMapping: mocks.confirmPaseliPaymentMapping,
  getPaseliPaymentMappings: mocks.getPaseliPaymentMappings,
  recordPaseliPaymentMappings: mocks.recordPaseliPaymentMappings,
}));
vi.mock("../logger.js", () => ({ info: mocks.info, warn: mocks.warn }));
vi.mock("../scrapers/cash-flow-history.js", () => ({
  ensureCurrentCashFlowView: mocks.ensureCurrentCashFlowView,
  extractCashFlowFromPage: mocks.extractCashFlowFromPage,
  moveCashFlowPeriod: mocks.moveCashFlowPeriod,
  readDisplayedCashFlowPeriod: mocks.readDisplayedCashFlowPeriod,
}));
vi.mock("../scrapers/group.js", () => ({
  createGroupScope: mocks.createGroupScope,
  NO_GROUP_ID: "0",
  switchGroup: mocks.switchGroup,
}));
vi.mock("./api.js", () => ({
  crawlAndReadPaseliTransactions: mocks.crawlAndReadPaseliTransactions,
}));
vi.mock("./money-forward.js", () => ({
  assertPaseliAccountsAvailable: mocks.assertPaseliAccountsAvailable,
  getPaseliAccountHash: mocks.getPaseliAccountHash,
  getPaseliTransferAccountHash: mocks.getPaseliTransferAccountHash,
  isPaseliTransferTarget: mocks.isPaseliTransferTarget,
  openPaseliTransferEditor: mocks.openPaseliTransferEditor,
  readPaseliChargeRowState: mocks.readPaseliChargeRowState,
  submitPaseliTransferTarget: mocks.submitPaseliTransferTarget,
  submitPaseliPayment: mocks.submitPaseliPayment,
  switchPaseliChargeToTransfer: mocks.switchPaseliChargeToTransfer,
}));

import { getPaseliHistoryRange, runPaseliPaymentImport } from "./importer.js";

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
let databaseMappings: PaseliPaymentMapping[] = [];
let events: string[] = [];
const dispose = vi.fn<() => Promise<void>>();

function payment(id: number, date: string, description = "Service A") {
  return { id, date, kind: "payment" as const, description, amount: 120 };
}

function mappingFor(source: ReturnType<typeof payment>, moneyForwardTransactionId: string | null) {
  return {
    crawlersTransactionId: source.id,
    moneyForwardTransactionId,
    paymentDate: source.date,
    paymentDescription: source.description,
    paymentAmount: source.amount,
  };
}

function chargeCandidate(
  overrides: Partial<PaseliChargeCandidateRow> = {},
): PaseliChargeCandidateRow {
  return {
    mfId: "mf-charge-a",
    date: "2025-03-12",
    description: "PASELI Charge",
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
  vi.setSystemTime(new Date("2026-12-31T12:00:00+09:00"));
  vi.clearAllMocks();
  activePeriod = periods[2]!;
  serverItemsByMonth = {};
  displayedItemsByMonth = {};
  databaseMappings = [];
  events = [];
  mocks.getDb.mockReturnValue({});
  mocks.assertPaseliAccountsAvailable.mockResolvedValue(undefined);
  mocks.getPaseliChargeCandidateRows.mockResolvedValue([]);
  mocks.getPaseliPaymentMappings.mockImplementation(async () => [...databaseMappings]);
  mocks.confirmPaseliPaymentMapping.mockImplementation(async (_db, id, moneyForwardId) => {
    const mapping = databaseMappings.find((candidate) => candidate.crawlersTransactionId === id);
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
  mocks.getPaseliAccountHash.mockResolvedValue("paseli-account-hash");
  mocks.getPaseliTransferAccountHash.mockResolvedValue("paseli-transfer-account-hash");
  mocks.isPaseliTransferTarget.mockResolvedValue(true);
  mocks.readPaseliChargeRowState.mockResolvedValue({
    found: false,
    isManual: false,
    isExcluded: false,
    isTransfer: false,
    hasTransferTarget: false,
    canSwitchToTransfer: false,
  });
  mocks.submitPaseliPayment.mockImplementation(async (_page, value) => {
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
  mocks.recordPaseliPaymentMappings.mockImplementation(async (_db, mappings) => {
    for (const mapping of mappings) {
      if (
        databaseMappings.some(
          (candidate) => candidate.crawlersTransactionId === mapping.crawlersTransactionId,
        )
      ) {
        continue;
      }
      databaseMappings.push({ ...mapping });
      events.push(
        mapping.moneyForwardTransactionId === null
          ? `pending:${mapping.crawlersTransactionId}`
          : `mapping:${mapping.crawlersTransactionId}:${mapping.moneyForwardTransactionId}`,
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

describe("getPaseliHistoryRange", () => {
  test("starts at January of the previous calendar year", () => {
    expect(getPaseliHistoryRange(new Date("2026-12-31T12:00:00+09:00"))).toEqual({
      from: "2025-01-01",
      months: 24,
    });
  });
});

describe("runPaseliPaymentImport", () => {
  test("does nothing when CRAWLERS_API_URL is missing", async () => {
    await runPaseliPaymentImport(page, null);

    expect(mocks.crawlAndReadPaseliTransactions).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not touch Money Forward while PASELI crawling is disabled", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({ status: "disabled" });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.info).toHaveBeenCalledWith("PASELI crawler is disabled; skipped payment import.");
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not open Money Forward when a failed crawl has no saved transactions", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "failed",
      transactions: [],
      errorMessage: "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
    });

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
    );

    expect(mocks.warn).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("imports saved payments and charges before reporting a failed crawl", async () => {
    const errorMessage = "The PASELI crawl failed. Check the crawler configuration, then retry.";
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "failed",
      transactions: [payment(1, "2025-03-12"), { ...payment(2, "2025-03-13"), kind: "charge" }],
      errorMessage,
    });
    mocks.warn.mockImplementation(() => events.push("crawl-warning"));

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      errorMessage,
    );

    expect(events[0]).toBe("crawl-warning");
    expect(events).toContain("submit:1");
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-1")]);
    expect(mocks.getPaseliChargeCandidateRows).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(errorMessage);
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("keeps a payment registration error after warning about a failed crawl", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "failed",
      transactions: [payment(1, "2025-03-12")],
      errorMessage: "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
    });
    mocks.submitPaseliPayment.mockRejectedValue(new Error("Could not submit a PASELI payment."));

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Could not submit a PASELI payment.",
    );

    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
    );
    expect(mocks.getPaseliChargeCandidateRows).not.toHaveBeenCalled();
  });

  test("keeps a charge import error after warning about a failed crawl", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "failed",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
      errorMessage: "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([chargeCandidate()]);
    mocks.readPaseliChargeRowState.mockRejectedValue(new Error("Could not read charge rows."));

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Could not read charge rows.",
    );

    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
    );
    expect(mocks.createGroupScope).toHaveBeenCalledOnce();
  });

  test("does not open Money Forward when there are no unregistered payments", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [
        payment(1, "2025-02-12"),
        { ...payment(2, "2025-02-13", "Charge A"), kind: "charge" },
      ],
    });
    databaseMappings = [mappingFor(payment(1, "2025-02-12"), "mf-known")];

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.getDb).toHaveBeenCalledTimes(2);
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not open Money Forward when the charge candidate query is empty", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.getPaseliChargeCandidateRows).toHaveBeenCalledOnce();
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("does not inspect or change charge candidates when payment registration fails", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12"), { ...payment(2, "2025-03-13"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([
      chargeCandidate({ type: "expense", isTransfer: false }),
    ]);
    mocks.submitPaseliPayment.mockRejectedValue(new Error("Payment registration failed."));

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Payment registration failed.",
    );

    expect(mocks.getPaseliChargeCandidateRows).not.toHaveBeenCalled();
    expect(mocks.switchPaseliChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitPaseliTransferTarget).not.toHaveBeenCalled();
  });

  test("checks transfer destination availability before changing unresolved transfers", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([chargeCandidate()]);
    mocks.readPaseliChargeRowState.mockResolvedValue(unresolvedChargeState);
    mocks.getPaseliTransferAccountHash.mockRejectedValue(
      new Error("Exactly one PASELI transfer destination must be available."),
    );

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Exactly one PASELI transfer destination must be available.",
    );

    expect(mocks.openPaseliTransferEditor).toHaveBeenCalledOnce();
    expect(mocks.switchPaseliChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitPaseliTransferTarget).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("switches a charge, sets its transfer target, and queues its accounting month", async () => {
    const candidate = chargeCandidate({
      type: "expense",
      isTransfer: false,
    });
    const states = new Map([[candidate.mfId, switchableChargeState]]);
    let activeTransferId = "";
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([candidate]);
    mocks.assertPaseliAccountsAvailable.mockImplementation(async () => {
      events.push("account-check");
    });
    mocks.readPaseliChargeRowState.mockImplementation(async (_page, mfId) => {
      return states.get(mfId as string);
    });
    mocks.switchPaseliChargeToTransfer.mockImplementation(async (_page, mfId) => {
      events.push(`switch:${mfId as string}`);
      states.set(mfId as string, unresolvedChargeState);
    });
    mocks.openPaseliTransferEditor.mockImplementation(async (_page, mfId) => {
      activeTransferId = mfId as string;
    });
    mocks.submitPaseliTransferTarget.mockImplementation(async () => {
      states.set(activeTransferId, { ...unresolvedChargeState, hasTransferTarget: true });
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-03");
    expect(events.indexOf("refetch:2025-03")).toBeLessThan(events.indexOf("account-check"));
    expect(events.indexOf("account-check")).toBeLessThan(
      events.indexOf(`switch:${candidate.mfId}`),
    );
    expect(mocks.switchPaseliChargeToTransfer).toHaveBeenCalledOnce();
    expect(mocks.submitPaseliTransferTarget).toHaveBeenCalledOnce();
    expect(mocks.isPaseliTransferTarget).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("preflights PASELI source and destination accounts before changing an expense row", async () => {
    const candidate = chargeCandidate({ type: "expense", isTransfer: false });
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([candidate]);
    mocks.readPaseliChargeRowState.mockResolvedValue(switchableChargeState);
    mocks.assertPaseliAccountsAvailable.mockRejectedValue(
      new Error("Exactly one PASELI transfer destination must be available."),
    );

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Exactly one PASELI transfer destination must be available.",
    );

    expect(mocks.assertPaseliAccountsAvailable).toHaveBeenCalledWith(page);
    expect(mocks.switchPaseliChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitPaseliTransferTarget).not.toHaveBeenCalled();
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
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-01-05"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([
      databaseExpense,
      databaseTransfer,
      manualRow,
    ]);
    mocks.readPaseliChargeRowState.mockImplementation(async (_page, mfId) =>
      states.get(mfId as string),
    );

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.registerCashFlowRefetchMonth.mock.calls.map(([, month]) => month)).toEqual([
      "2025-03",
    ]);
    expect(mocks.switchPaseliChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitPaseliTransferTarget).not.toHaveBeenCalled();
  });

  test("queues the month of a candidate row missing from the screen", async () => {
    const candidate = chargeCandidate({ type: "expense", isTransfer: false });
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([candidate]);
    mocks.readPaseliChargeRowState.mockResolvedValue({
      ...switchableChargeState,
      found: false,
      canSwitchToTransfer: false,
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-03");
    expect(mocks.switchPaseliChargeToTransfer).not.toHaveBeenCalled();
    expect(mocks.submitPaseliTransferTarget).not.toHaveBeenCalled();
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
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([first, second]);
    mocks.readPaseliChargeRowState.mockImplementation(async (_page, mfId) =>
      unresolvedStates.get(mfId as string),
    );
    mocks.switchPaseliChargeToTransfer.mockImplementation(async (_page, mfId) => {
      unresolvedStates.set(mfId as string, unresolvedChargeState);
    });
    mocks.openPaseliTransferEditor.mockImplementation(async (_page, mfId) => {
      activeTransferId = mfId as string;
    });
    mocks.submitPaseliTransferTarget.mockImplementation(async () => {
      unresolvedStates.set(activeTransferId, {
        ...unresolvedChargeState,
        hasTransferTarget: true,
      });
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    const switchOrders = mocks.switchPaseliChargeToTransfer.mock.invocationCallOrder;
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
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([first, second]);
    mocks.readPaseliChargeRowState.mockResolvedValue(switchableChargeState);

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Money Forward did not switch a PASELI charge to an unresolved transfer.",
    );

    expect(mocks.switchPaseliChargeToTransfer).toHaveBeenCalledOnce();
    expect(mocks.submitPaseliTransferTarget).not.toHaveBeenCalled();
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
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [{ ...payment(1, "2025-03-12"), kind: "charge" }],
    });
    mocks.getPaseliChargeCandidateRows.mockResolvedValue([first, second]);
    mocks.readPaseliChargeRowState.mockImplementation(async (_page, mfId) => {
      return states.get(mfId as string);
    });
    mocks.openPaseliTransferEditor.mockImplementation(async (_page, mfId) => {
      activeTransferId = mfId as string;
    });
    mocks.submitPaseliTransferTarget.mockImplementation(async () => {
      states.set(activeTransferId, resolvedState);
    });
    mocks.isPaseliTransferTarget.mockResolvedValue(false);

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Money Forward did not save the PASELI transfer destination.",
    );

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-03");
    expect(mocks.submitPaseliTransferTarget).toHaveBeenCalledOnce();
    expect(mocks.openPaseliTransferEditor.mock.calls.map(([, mfId]) => mfId)).toEqual([
      first.mfId,
      first.mfId,
    ]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("does not switch groups when the original group cannot be read", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.createGroupScope.mockResolvedValueOnce({
      originalGroup: null,
      [Symbol.asyncDispose]: dispose,
    });

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Could not read the original Money Forward group selection.",
    );

    expect(mocks.switchGroup).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("queues every affected month, then submits, reloads, verifies, and records each payment", async () => {
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-02-12"), payment(2, "2025-03-12")],
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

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
    expect(mocks.recordPaseliPaymentMappings).toHaveBeenCalledTimes(2);
    expect(databaseMappings).toEqual([
      mappingFor(payment(1, "2025-02-12"), "mf-1"),
      mappingFor(payment(2, "2025-03-12"), "mf-2"),
    ]);
    expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("fails if accounting period navigation reverses direction", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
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

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Could not open Money Forward accounting month 2025-02.",
    );

    expect(mocks.moveCashFlowPeriod.mock.calls.map(([, direction]) => direction)).toEqual([
      "previous",
      "previous",
    ]);
    expect(mocks.submitPaseliPayment).not.toHaveBeenCalled();
  });

  test("includes an accounting period that starts before the January history boundary", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-01-05")],
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-01");
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-01-05"), "mf-1")]);
  });

  test("keeps an accepted but unconfirmed mapping when the reloaded page has no new row", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitPaseliPayment.mockImplementation(async () => {
      events.push("submit:1");
    });

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      /^PASELI payment confirmation failed for accounting month 2025-03 \(0 matching rows\)\.$/,
    );

    expect(events.slice(-3)).toEqual(["submit:1", "pending:1", "goto"]);
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), null)]);
    expect(mocks.confirmPaseliPaymentMapping).not.toHaveBeenCalled();
  });

  test("recovers a pending mapping from a matching row on the next run", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    databaseMappings = [mappingFor(payment(1, "2025-03-12"), null)];
    setServerItems("2025-03", [cashFlowItem("mf-recovered", "2025-03-12")]);

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-recovered")]);
    expect(events).toEqual(["goto", "refetch:2025-03", "confirm:1:mf-recovered"]);
    expect(mocks.submitPaseliPayment).not.toHaveBeenCalled();
  });

  test("does not recover a pending payment from one row with different content", async () => {
    const pendingPayment = payment(1, "2025-03-12");
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [pendingPayment],
    });
    databaseMappings = [mappingFor(pendingPayment, null)];
    setServerItems("2025-03", [
      cashFlowItem("mf-unrelated", pendingPayment.date, "Different expense"),
    ]);

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "1 PASELI payment(s) are awaiting confirmation for Money Forward accounting month 2025-03. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.",
    );

    expect(databaseMappings).toEqual([mappingFor(pendingPayment, null)]);
    expect(mocks.confirmPaseliPaymentMapping).not.toHaveBeenCalled();
    expect(mocks.submitPaseliPayment).not.toHaveBeenCalled();
  });

  test("does not submit again when a pending row is still absent", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    databaseMappings = [mappingFor(payment(1, "2025-03-12"), null)];

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "1 PASELI payment(s) are awaiting confirmation for Money Forward accounting month 2025-03. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.",
    );

    expect(mocks.submitPaseliPayment).not.toHaveBeenCalled();
    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), null)]);
  });

  test("confirms by date and amount when Money Forward changes the saved content", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitPaseliPayment.mockImplementation(async (_page, value) => {
      const submitted = value as ReturnType<typeof payment>;
      setServerItems("2025-03", [cashFlowItem("mf-changed", submitted.date, "Edited content")]);
      events.push(`submit:${submitted.id}`);
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-changed")]);
  });

  test("maps only the required number when matching rows are in excess", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    setServerItems("2025-03", [
      cashFlowItem("mf-extra-b", "2025-03-12"),
      cashFlowItem("mf-extra-a", "2025-03-12"),
    ]);

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(databaseMappings).toEqual([mappingFor(payment(1, "2025-03-12"), "mf-extra-a")]);
    expect(mocks.submitPaseliPayment).not.toHaveBeenCalled();
    expect(mocks.registerCashFlowRefetchMonth).not.toHaveBeenCalled();
  });

  test("does not reuse a row recovered for an awaiting payment as an unregistered payment match", async () => {
    const firstPayment = payment(1, "2025-03-12");
    const secondPayment = payment(2, "2025-03-12");
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [firstPayment, secondPayment],
    });
    databaseMappings = [mappingFor(firstPayment, null)];
    setServerItems("2025-03", [cashFlowItem("mf-existing", "2025-03-12")]);

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(databaseMappings).toEqual([
      mappingFor(firstPayment, "mf-existing"),
      mappingFor(secondPayment, "mf-2"),
    ]);
    expect(mocks.submitPaseliPayment).toHaveBeenCalledTimes(1);
    expect(mocks.submitPaseliPayment).toHaveBeenCalledWith(
      page,
      secondPayment,
      "paseli-account-hash",
    );
  });

  test("uses stored pending details when crawler history no longer includes the payment", async () => {
    const awaitingPayment = payment(1, "2025-03-12");
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(2, "2025-03-13")],
    });
    databaseMappings = [mappingFor(awaitingPayment, null)];

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "1 PASELI payment(s) are awaiting confirmation for Money Forward accounting month 2025-03. Check whether the payments are already recorded in Money Forward. If a payment was saved with a different date, amount, or content, edit that expense to match; add a matching expense only if the payment is not present.",
    );

    expect(mocks.submitPaseliPayment).not.toHaveBeenCalled();
  });

  test("does not let an out-of-range pending payment block current payments", async () => {
    const oldPayment = payment(1, "2024-12-12");
    const currentPayment = payment(2, "2025-03-12");
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [currentPayment],
    });
    databaseMappings = [mappingFor(oldPayment, null)];

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.submitPaseliPayment).toHaveBeenCalledOnce();
    expect(mocks.submitPaseliPayment).toHaveBeenCalledWith(
      page,
      currentPayment,
      "paseli-account-hash",
    );
  });

  test("does not leave a pending mapping when Money Forward rejects the submission", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitPaseliPayment.mockRejectedValue(
      new Error("Money Forward rejected a PASELI payment (HTTP 500)."),
    );

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      "Money Forward rejected a PASELI payment (HTTP 500).",
    );

    expect(databaseMappings).toEqual([]);
    expect(goto).toHaveBeenCalledTimes(1);
  });

  test("preserves the import error when restoring the group also fails", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitPaseliPayment.mockRejectedValue(new Error("Could not submit a PASELI payment."));
    dispose.mockRejectedValue(new Error("private group details"));

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      /^Could not submit a PASELI payment\.$/,
    );

    expect(mocks.warn).toHaveBeenCalledWith(
      "Could not restore the original Money Forward group selection after PASELI import failed.",
    );
    expect(databaseMappings).toEqual([]);
  });
});
