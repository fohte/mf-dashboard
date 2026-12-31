import type { Page } from "playwright";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { PaseliCrawlResult } from "./api.js";
import type { PaseliPaymentMapping } from "./reconcile.js";

const mocks = vi.hoisted(() => ({
  crawlAndReadPaseliTransactions:
    vi.fn<(baseUrl: string, from: string) => Promise<PaseliCrawlResult>>(),
  getDb: vi.fn<() => object>(),
  getPaseliPaymentMappings: vi.fn<(db: object) => Promise<PaseliPaymentMapping[]>>(),
  info: vi.fn<(message: string) => void>(),
  createGroupScope: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  registerCashFlowRefetchMonth: vi.fn<(db: object, month: string) => Promise<void>>(),
  recordPaseliPaymentMappings:
    vi.fn<(db: object, mappings: readonly PaseliPaymentMapping[]) => Promise<void>>(),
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
vi.mock("../logger.js", () => ({ info: mocks.info }));
vi.mock("../scrapers/group.js", () => ({
  createGroupScope: mocks.createGroupScope,
  NO_GROUP_ID: "0",
  switchGroup: mocks.switchGroup,
}));
vi.mock("./api.js", () => ({
  crawlAndReadPaseliTransactions: mocks.crawlAndReadPaseliTransactions,
}));

import { getPaseliHistoryRange, runPaseliPaymentImport } from "./importer.js";

const goto = vi.fn<(...args: unknown[]) => void>();
const page = { goto } as unknown as Page;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDb.mockReturnValue({});
  mocks.getPaseliPaymentMappings.mockResolvedValue([]);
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
});
