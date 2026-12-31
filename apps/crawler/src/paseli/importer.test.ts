import type { PaseliPaymentMapping } from "@mf-dashboard/db/repository/paseli-payments";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CashFlowPeriod } from "../scrapers/cash-flow-history.js";
import type { PaseliCrawlResult } from "./api.js";

const mocks = vi.hoisted(() => ({
  crawlAndReadPaseliTransactions:
    vi.fn<(baseUrl: string, from: string) => Promise<PaseliCrawlResult>>(),
  getDb: vi.fn<() => object>(),
  getPaseliPaymentMappings: vi.fn<(db: object) => Promise<PaseliPaymentMapping[]>>(),
  info: vi.fn<(message: string) => void>(),
  warn: vi.fn<(message: string) => void>(),
  createGroupScope: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  ensureCurrentCashFlowView: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  extractCashFlowFromPage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getPaseliAccountHash: vi.fn<(...args: unknown[]) => Promise<string>>(),
  moveCashFlowPeriod: vi.fn<(...args: unknown[]) => Promise<CashFlowPeriod | null>>(),
  readDisplayedCashFlowPeriod: vi.fn<(...args: unknown[]) => Promise<CashFlowPeriod>>(),
  registerCashFlowRefetchMonth: vi.fn<(db: object, month: string) => Promise<void>>(),
  recordPaseliPaymentMappings:
    vi.fn<(db: object, mappings: readonly PaseliPaymentMapping[]) => Promise<void>>(),
  submitPaseliPayment: vi.fn<(...args: unknown[]) => Promise<void>>(),
  switchGroup: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock("@mf-dashboard/db", () => ({
  getDb: mocks.getDb,
}));
vi.mock("@mf-dashboard/db/repository/transactions", () => ({
  registerCashFlowRefetchMonth: mocks.registerCashFlowRefetchMonth,
}));
vi.mock("@mf-dashboard/db/repository/paseli-payments", () => ({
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
  getPaseliAccountHash: mocks.getPaseliAccountHash,
  submitPaseliPayment: mocks.submitPaseliPayment,
}));

import { getPaseliHistoryRange, runPaseliPaymentImport } from "./importer.js";

const goto = vi.fn<(...args: unknown[]) => void>();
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
let itemsByMonth: Record<string, CashFlowItem[]> = {};
let events: string[] = [];
const dispose = vi.fn<() => Promise<void>>();

function payment(id: number, date: string) {
  return { id, date, kind: "payment" as const, description: "Service A", amount: 120 };
}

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

beforeEach(() => {
  vi.clearAllMocks();
  activePeriod = periods[2]!;
  itemsByMonth = {};
  events = [];
  mocks.getDb.mockReturnValue({});
  mocks.getPaseliPaymentMappings.mockResolvedValue([]);
  dispose.mockResolvedValue(undefined);
  mocks.ensureCurrentCashFlowView.mockResolvedValue(activePeriod);
  mocks.readDisplayedCashFlowPeriod.mockImplementation(async () => activePeriod);
  mocks.moveCashFlowPeriod.mockImplementation(async (_page, direction) => {
    const currentIndex = periods.findIndex(({ month }) => month === activePeriod.month);
    const nextIndex = currentIndex + (direction === "next" ? 1 : -1);
    const nextPeriod = periods[nextIndex];
    if (!nextPeriod) return null;
    activePeriod = nextPeriod;
    return activePeriod;
  });
  mocks.extractCashFlowFromPage.mockImplementation(async (_page, period) => {
    const requestedPeriod = period as CashFlowPeriod;
    return { month: requestedPeriod.month, items: itemsByMonth[requestedPeriod.month] ?? [] };
  });
  mocks.createGroupScope.mockResolvedValue({ [Symbol.asyncDispose]: dispose });
  mocks.registerCashFlowRefetchMonth.mockImplementation(async (_db, month) => {
    events.push(`refetch:${month}`);
  });
  mocks.getPaseliAccountHash.mockResolvedValue("paseli-account-hash");
  mocks.submitPaseliPayment.mockImplementation(async (_page, value) => {
    const submittedPayment = value as ReturnType<typeof payment>;
    events.push(`submit:${submittedPayment.id}`);
    const month = submittedPayment.date.slice(0, 7);
    itemsByMonth[month] = [
      ...(itemsByMonth[month] ?? []),
      cashFlowItem(`mf-${submittedPayment.id}`, submittedPayment.date),
    ];
  });
  mocks.recordPaseliPaymentMappings.mockImplementation(async (_db, mappings) => {
    events.push(`record:${mappings.length}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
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

  test("does not open Money Forward when there are no unregistered payments", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [
        {
          id: 1,
          date: "2025-02-12",
          kind: "payment",
          description: "Service A",
          amount: 120,
        },
        {
          id: 2,
          date: "2025-02-13",
          kind: "charge",
          description: "Charge A",
          amount: 500,
        },
      ],
    });
    mocks.getPaseliPaymentMappings.mockResolvedValue([
      { crawlersTransactionId: 1, moneyForwardTransactionId: "mf-transaction-a" },
    ]);

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.getDb).toHaveBeenCalledOnce();
    expect(mocks.createGroupScope).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test("queues all affected months before registering and records only verified rows", async () => {
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-02-12"), payment(2, "2025-03-12")],
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(events.slice(0, 2)).toEqual(["refetch:2025-02", "refetch:2025-03"]);
    expect(events.filter((event) => event.startsWith("submit:"))).toEqual(["submit:1", "submit:2"]);
    expect(mocks.recordPaseliPaymentMappings).toHaveBeenCalledTimes(2);
    expect(mocks.recordPaseliPaymentMappings.mock.calls.map(([, rows]) => rows)).toEqual([
      [{ crawlersTransactionId: 1, moneyForwardTransactionId: "mf-1" }],
      [{ crawlersTransactionId: 2, moneyForwardTransactionId: "mf-2" }],
    ]);
    expect(mocks.moveCashFlowPeriod.mock.calls.map(([, direction]) => direction)).toEqual([
      "previous",
      "next",
    ]);
    expect(timerSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("includes an accounting period that starts before the January history boundary", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-01-05")],
    });

    await runPaseliPaymentImport(page, "http://crawlers.example");

    expect(mocks.moveCashFlowPeriod.mock.calls.map(([, direction]) => direction)).toEqual([
      "previous",
      "previous",
    ]);
    expect(mocks.registerCashFlowRefetchMonth).toHaveBeenCalledWith({}, "2025-01");
    expect(mocks.recordPaseliPaymentMappings).toHaveBeenCalledWith({}, [
      { crawlersTransactionId: 1, moneyForwardTransactionId: "mf-1" },
    ]);
  });

  test("does not register mappings when post-submit count verification fails", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    mocks.submitPaseliPayment.mockImplementation(async () => {
      events.push("submit:1");
    });

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      /^PASELI payment count verification failed for accounting month 2025-03\.$/,
    );

    expect(events).toEqual(["refetch:2025-03", "submit:1"]);
    expect(mocks.recordPaseliPaymentMappings).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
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
    expect(mocks.recordPaseliPaymentMappings).not.toHaveBeenCalled();
  });

  test("rejects excess matching expenses before registering and restores the group", async () => {
    mocks.crawlAndReadPaseliTransactions.mockResolvedValue({
      status: "ready",
      transactions: [payment(1, "2025-03-12")],
    });
    itemsByMonth["2025-03"] = [
      cashFlowItem("mf-a", "2025-03-12"),
      cashFlowItem("mf-b", "2025-03-12"),
    ];

    await expect(runPaseliPaymentImport(page, "http://crawlers.example")).rejects.toThrow(
      /^PASELI payment count verification failed before registration\.$/,
    );

    expect(mocks.registerCashFlowRefetchMonth).not.toHaveBeenCalled();
    expect(mocks.submitPaseliPayment).not.toHaveBeenCalled();
    expect(mocks.recordPaseliPaymentMappings).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
