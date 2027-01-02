import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeDb, getDb, initDb, schema } from "@mf-dashboard/db";
import { getManualExpense, insertManualExpense } from "@mf-dashboard/db/repository/manual-expenses";
import { saveScrapedDataBatch } from "@mf-dashboard/db/repository/save-scraped-data";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { acquireCrawlerRunLock } from "./crawler-run-lock.js";
import { processManualExpense } from "./manual-expense-registration.js";
import {
  createManualExpenseService,
  DatabaseUnavailableError,
  type ExpenseInput,
  parseExpenseInput,
} from "./manual-expense.js";
import type { CashFlowPeriod } from "./scrapers/cash-flow-history.js";

const mocks = vi.hoisted(() => ({
  submitExpense: vi.fn<(...args: any[]) => Promise<{ kind: string }>>(),
  extractCashFlow: vi.fn<(page: unknown, period: CashFlowPeriod) => Promise<unknown>>(),
  updateCategory: vi.fn<() => Promise<{ ok: boolean }>>(),
  restoreGroup: vi.fn<() => Promise<void>>(),
  notifyWebRefresh: vi.fn<() => Promise<void>>(),
  rows: [] as CashFlowItem[],
}));

const page = vi.hoisted(() => {
  const fake = {
    goto: async () => {},
    close: async () => {},
    context: () => ({ newPage: async () => fake }),
  };
  return fake;
});

vi.mock("playwright", () => ({
  chromium: { launch: async () => ({ close: async () => {} }) },
}));
vi.mock("./auth/login.js", () => ({ loginWithAuthState: async () => {} }));
vi.mock("./browser/context.js", () => ({
  createBrowserContext: async () => ({ newPage: async () => page }),
}));
vi.mock("./scrapers/group.js", () => ({
  NO_GROUP_ID: "0",
  isNoGroup: (id: string) => id === "0",
  switchGroup: async () => {},
  getAllGroups: async () => [{ id: "0" }, { id: "group-a" }],
  createGroupScope: async () => ({
    originalGroup: { id: "group-a" },
    [Symbol.asyncDispose]: mocks.restoreGroup,
  }),
}));
vi.mock("./scrapers/category-candidates.js", () => ({
  scrapeCategoryCandidates: async () => [
    {
      largeCategoryName: "Category A",
      middleCategoryName: "Subcategory A",
      largeCategoryId: "1",
      middleCategoryId: "2",
      isIncome: false,
    },
  ],
}));
vi.mock("./scrapers/cash-flow-history.js", () => ({
  extractCashFlowFromPage: mocks.extractCashFlow,
}));
vi.mock("./transaction-import/money-forward.js", () => ({
  readSpendingSourceOptions: async () => [
    { value: "source-a", label: "Example Pay (1,200円)" },
    { value: "0", label: "なし" },
  ],
}));
vi.mock("./expense-registration.js", async (importOriginal) => ({
  findNewExpenseRows: (await importOriginal<typeof import("./expense-registration.js")>())
    .findNewExpenseRows,
  submitExpense: mocks.submitExpense,
  locateAccountingPeriods: async (_page: unknown, entries: { date: string }[]) => {
    const month = entries[0]!.date.slice(0, 7);
    return [
      {
        month,
        periodStart: `${month}-01`,
        periodEnd: `${month}-28`,
        entries,
        items: structuredClone(mocks.rows),
      },
    ];
  },
  reloadAccountingMonth: async () => structuredClone(mocks.rows),
  reloadAccountingMonthView: async () => {},
}));
vi.mock("./hooks/helpers.js", () => ({
  getCsrfToken: async () => "csrf",
  updateTransactionCategory: mocks.updateCategory,
}));
vi.mock("./category-decision/config.js", () => ({
  loadCategoryDecisionConfig: async () => ({ config: null }),
}));
vi.mock("./web-refresh.js", () => ({ notifyWebRefresh: mocks.notifyWebRefresh }));
vi.mock("./observability.js", () => ({ captureExceptionOnce: vi.fn<() => void>() }));

const TODAY = "2026-01-15";

function row(overrides: Partial<CashFlowItem> = {}): CashFlowItem {
  return {
    mfId: `row-${mocks.rows.length + 1}`,
    date: TODAY,
    category: "未分類",
    subCategory: null,
    description: "Example Store",
    amount: 500,
    type: "expense",
    isTransfer: false,
    isExcludedFromCalculation: false,
    ...overrides,
  };
}

async function savesRow(
  _page: Page,
  expense: { date: string; description: string; amount: number },
) {
  const { date, description, amount } = expense;
  mocks.rows.push(row({ date, description, amount }));
  return { kind: "accepted" };
}

function input(overrides: Partial<ExpenseInput> = {}): ExpenseInput {
  return {
    requestId: "00000000-0000-4000-8000-000000000001",
    amount: 500,
    description: "Example Store",
    source: "なし",
    allowDuplicate: false,
    ...overrides,
  };
}

const secondId = "00000000-0000-4000-8000-000000000002";

let tempDir: string;
let lockPath: string;
const originalDbPath = process.env.DB_PATH;
const originalDryRun = process.env.DRY_RUN;

function createService({ deadlineMs = 5000, waitMs = 5000 } = {}) {
  return createManualExpenseService({
    processExpense: (withDb, expense) =>
      processManualExpense(withDb, expense, { deadlineMs, restoreMs: 1000 }),
    acquireLock: () => acquireCrawlerRunLock("expense", { lockPath }),
    optionsPath: path.join(tempDir, "expense-options.json"),
    waitMs,
    pollMs: 5,
    lockRetryMs: 5,
    nextItemDelayMs: 0,
  });
}

const saved = (requestId = input().requestId) => getManualExpense(getDb(), requestId);

async function insert(
  status: "processing" | "sending",
  requestId: string,
  previousMfIds: string[] | null,
) {
  await insertManualExpense(getDb(), {
    requestId,
    inputDate: null,
    date: TODAY,
    amount: 500,
    description: requestId,
    source: "なし",
    category: null,
    subCategory: null,
    allowDuplicate: false,
    status,
    previousMfIds,
    categoryStatus: "pending",
    syncStatus: "pending",
  });
}

beforeEach(async () => {
  // Advancing, so that the response wait can expire.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(new Date(`${TODAY}T03:00:00Z`));
  vi.clearAllMocks();
  mocks.rows.length = 0;
  mocks.submitExpense.mockReset().mockImplementation(savesRow);
  mocks.extractCashFlow.mockReset().mockImplementation(async (_page, period) => ({
    ...period,
    isComplete: true,
    totalIncome: 0,
    totalExpense: 0,
    balance: 0,
    items: structuredClone(mocks.rows),
  }));
  mocks.updateCategory.mockResolvedValue({ ok: true });
  mocks.notifyWebRefresh.mockResolvedValue();
  delete process.env.DRY_RUN;

  tempDir = await mkdtemp(path.join(os.tmpdir(), "mf-dashboard-manual-expense-"));
  lockPath = path.join(tempDir, "crawler-run.lock");
  process.env.DB_PATH = path.join(tempDir, "test.db");
  await initDb();
  const timestamp = new Date().toISOString();
  await getDb()
    .insert(schema.groups)
    .values({ id: "group-a", name: "Group A", createdAt: timestamp, updatedAt: timestamp });
});

afterEach(async () => {
  vi.useRealTimers();
  closeDb();
  if (originalDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = originalDbPath;
  if (originalDryRun === undefined) delete process.env.DRY_RUN;
  else process.env.DRY_RUN = originalDryRun;
  // The worker can still be releasing its lock after the request was answered.
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5 });
});

describe("parseExpenseInput", () => {
  const { allowDuplicate: _, ...valid } = input();

  test("accepts a request without optional fields", () => {
    expect(parseExpenseInput(valid)).toEqual(input());
  });

  test.each([
    [{ requestId: "1" }, "requestId"],
    [{ date: "2026-01-16" }, "date"],
    [{ date: "2026-02-30" }, "date"],
    [{ date: "2000-01-01" }, "date"],
    [{ amount: 0 }, "amount"],
    [{ amount: 1.5 }, "amount"],
    [{ description: " " }, "description"],
    [{ source: undefined }, "source"],
    [{ category: "Category A" }, "subCategory"],
    [{ allowDuplicate: "true" }, "allowDuplicate"],
  ])("rejects %o", (override, field) => {
    expect(parseExpenseInput({ ...valid, ...override })).toBe(field);
  });
});

describe("manual expense registration", () => {
  test("registers the expense and saves only its month, including the group view", async () => {
    const service = createService();

    const result = await service.register(
      input({ category: "Category A", subCategory: "Subcategory A" }),
    );

    expect(result).toEqual({
      requestId: input().requestId,
      date: TODAY,
      status: "registered",
      category: "applied",
      sync: "synced",
    });
    const db = getDb();
    expect(await db.select().from(schema.transactions).all()).toMatchObject([
      { mfId: "row-1", category: "Category A", subCategory: "Subcategory A" },
    ]);
    expect(await db.select().from(schema.groupCashFlowPeriods).all()).toMatchObject([
      { groupId: "group-a", month: "2026-01" },
    ]);
    // Saving the month consumes the reservation made before the send.
    expect(await db.select().from(schema.cashFlowRefetchMonths).all()).toEqual([]);
    expect(mocks.notifyWebRefresh).toHaveBeenCalledOnce();
    expect(mocks.restoreGroup).toHaveBeenCalledOnce();
  });

  test("sends once for concurrent and repeated requests with the same ID", async () => {
    const service = createService();

    const results = await Promise.all([service.register(input()), service.register(input())]);
    const retried = await service.register(input());

    expect([...results, retried]).toMatchObject(Array(3).fill({ status: "registered" }));
    expect(mocks.submitExpense).toHaveBeenCalledOnce();
    await expect(service.register(input({ amount: 600 }))).resolves.toBe("mismatch");
  });

  test("requires confirmation for the same content under another request ID", async () => {
    const service = createService();
    await service.register(input());

    await expect(service.register(input({ requestId: secondId }))).resolves.toMatchObject({
      status: "not_registered",
      reason: "possible_duplicate",
    });
    expect(mocks.submitExpense).toHaveBeenCalledOnce();

    await expect(
      service.register(input({ requestId: secondId, allowDuplicate: true })),
    ).resolves.toMatchObject({ status: "registered" });
    expect(mocks.submitExpense).toHaveBeenCalledTimes(2);
  });

  test("treats a matching Money Forward row as a possible duplicate", async () => {
    mocks.rows.push(row());

    await expect(createService().register(input())).resolves.toMatchObject({
      status: "not_registered",
      reason: "possible_duplicate",
    });
    expect(mocks.submitExpense).not.toHaveBeenCalled();
  });

  test("does not resend an expense that was saved before the process failed", async () => {
    mocks.submitExpense.mockImplementationOnce(async (...args: [Page, any]) => {
      await savesRow(...args);
      throw new Error("browser crashed");
    });
    const service = createService();

    await expect(service.register(input())).resolves.toMatchObject({ status: "unknown" });
    await expect(service.register(input())).resolves.toMatchObject({ status: "registered" });
    expect(mocks.submitExpense).toHaveBeenCalledOnce();
  });

  test.each([
    { appeared: [], status: "registered", sends: 2 },
    { appeared: [{ description: "Another Store" }], status: "unknown", sends: 1 },
    { appeared: [{}, { mfId: "other" }], status: "unknown", sends: 1 },
  ])(
    "reads Money Forward before retrying an unknown result: $status with $sends send(s)",
    async ({ appeared, status, sends }) => {
      mocks.submitExpense.mockResolvedValueOnce({ kind: "unconfirmed" });
      const service = createService();
      await expect(service.register(input())).resolves.toMatchObject({
        status: "unknown",
        reason: "confirmation_failed",
      });
      for (const override of appeared) mocks.rows.push(row(override));

      await expect(service.register(input())).resolves.toMatchObject({ status });
      expect(mocks.submitExpense).toHaveBeenCalledTimes(sends);
    },
  );

  test("reports unresolved sources by name", async () => {
    await expect(createService().register(input({ source: "Missing" }))).resolves.toMatchObject({
      status: "not_registered",
      reason: "unknown_source",
      candidates: { sources: ["Example Pay", "なし"] },
    });
    expect(mocks.submitExpense).not.toHaveBeenCalled();
  });

  test("does not send in a dry run, and keeps the accepted date on a later retry", async () => {
    process.env.DRY_RUN = "true";
    const service = createService();
    await expect(service.register(input())).resolves.toMatchObject({
      status: "not_registered",
      reason: "dry_run",
    });
    expect(mocks.submitExpense).not.toHaveBeenCalled();

    delete process.env.DRY_RUN;
    vi.setSystemTime(new Date("2026-01-16T03:00:00Z"));

    await expect(service.register(input())).resolves.toMatchObject({
      status: "registered",
      date: TODAY,
    });
  });

  test("keeps a registration when the sync fails until a later crawl saves it", async () => {
    mocks.extractCashFlow.mockRejectedValueOnce(new Error("page changed"));
    const service = createService();

    await expect(service.register(input())).resolves.toMatchObject({
      status: "registered",
      sync: "failed",
    });
    expect(await getDb().select().from(schema.cashFlowRefetchMonths).all()).toMatchObject([
      { month: "2026-01" },
    ]);
    await saveScrapedDataBatch(getDb(), {
      groupOnlyData: [],
      historyMonths: [
        {
          month: "2026-01",
          items: mocks.rows,
          dateRange: { from: "2026-01-01", to: "2026-01-28" },
          isComplete: true,
        },
      ],
    });

    await expect(service.get(input().requestId)).resolves.toMatchObject({ sync: "synced" });
  });

  test("gives up at the deadline and ignores the abandoned run", async () => {
    let finishSend = (_result: { kind: string }) => {};
    mocks.submitExpense.mockImplementationOnce(
      () => new Promise((resolve) => (finishSend = resolve)),
    );
    const service = createService({ deadlineMs: 200 });

    await expect(service.register(input())).resolves.toMatchObject({ status: "unknown" });
    finishSend({ kind: "not_sent" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await saved()).toMatchObject({ status: "unknown", previousMfIds: [] });
    expect(mocks.restoreGroup).toHaveBeenCalledOnce();
    const lock = await acquireCrawlerRunLock("manual", { lockPath });
    await lock.release();
  });

  test("queues while the crawler runs and registers after it ends", async () => {
    const crawler = await acquireCrawlerRunLock("manual", { lockPath });
    const service = createService({ waitMs: 20 });

    await expect(service.register(input())).resolves.toMatchObject({ status: "queued" });
    expect(mocks.submitExpense).not.toHaveBeenCalled();
    await crawler.release();

    await vi.waitFor(async () => expect((await saved())?.syncStatus).toBe("synced"));
  });

  test("resumes queued work after a restart but never an interrupted send", async () => {
    await insert("processing", input().requestId, null);
    await insert("sending", secondId, []);

    await createService().resume();

    await vi.waitFor(async () => expect((await saved())?.syncStatus).toBe("synced"));
    expect(await saved(secondId)).toMatchObject({ status: "unknown", reason: "interrupted" });
    expect(mocks.submitExpense).toHaveBeenCalledOnce();
  });

  test("accepts and records while another connection is writing", async () => {
    const service = createService();
    let writing = () => {};
    const started = new Promise<void>((resolve) => (writing = resolve));
    const crawl = getDb().transaction(async (tx) => {
      await tx.insert(schema.cashFlowRefetchMonths).values({
        month: "2025-12",
        createdAt: TODAY,
        updatedAt: TODAY,
      });
      writing();
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await started;

    await expect(service.register(input())).resolves.toMatchObject({ status: "registered" });
    await crawl;
  });

  test("refuses requests without creating a missing database", async () => {
    process.env.DB_PATH = path.join(tempDir, "missing.db");

    await expect(createService().register(input())).rejects.toThrow(DatabaseUnavailableError);
    expect(existsSync(path.join(tempDir, "missing.db"))).toBe(false);
  });
});
