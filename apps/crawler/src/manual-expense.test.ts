import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeDb, getDb, initDb, schema } from "@mf-dashboard/db";
import { recordImportedPaymentMappings } from "@mf-dashboard/db/repository/imported-payments";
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
  login: vi.fn<() => Promise<void>>(),
  categorize: vi.fn<(options: { cashFlow: { items: CashFlowItem[] } }) => Promise<unknown>>(),
  scrapeCategories: vi.fn<() => Promise<unknown[]>>(),
  getAllGroups: vi.fn<() => Promise<{ id: string }[]>>(),
  categoryConfig: null as object | null,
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
vi.mock("./auth/login.js", () => ({ loginWithAuthState: mocks.login }));
vi.mock("./browser/context.js", () => ({
  createBrowserContext: async () => ({ newPage: async () => page }),
}));
vi.mock("./scrapers/group.js", () => ({
  NO_GROUP_ID: "0",
  isNoGroup: (id: string) => id === "0",
  switchGroup: async () => {},
  getAllGroups: mocks.getAllGroups,
  createGroupScope: async () => ({
    originalGroup: { id: "group-a" },
    [Symbol.asyncDispose]: mocks.restoreGroup,
  }),
}));
vi.mock("./scrapers/category-candidates.js", () => ({
  scrapeCategoryCandidates: mocks.scrapeCategories,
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
  loadCategoryDecisionConfig: async () => ({ config: mocks.categoryConfig }),
}));
vi.mock("./category-decision/categorize-cash-flow.js", () => ({
  categorizeCashFlowMonth: mocks.categorize,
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

function createService({
  deadlineMs = 5000,
  waitMs = 5000,
  afterFailure = () => {},
  acquireLock = () => acquireCrawlerRunLock("expense", { lockPath }),
} = {}) {
  const ownDir = tempDir;
  return createManualExpenseService({
    processExpense: (withDb, expense) =>
      processManualExpense(withDb, expense, { deadlineMs, restoreMs: 1000 }).catch(
        (err: unknown) => {
          afterFailure();
          throw err;
        },
      ),
    // A worker that outlives its test would otherwise take the records of the next one, since
    // the database path is read on every access.
    acquireLock: () => (ownDir === tempDir ? acquireLock() : new Promise<never>(() => {})),
    optionsPath: path.join(tempDir, "expense-options.json"),
    waitMs,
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
  vi.useFakeTimers({ toFake: ["Date"] });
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
  mocks.getAllGroups.mockReset().mockResolvedValue([{ id: "0" }, { id: "group-a" }]);
  mocks.scrapeCategories.mockReset().mockResolvedValue([
    {
      largeCategoryName: "Category A",
      middleCategoryName: "Subcategory A",
      largeCategoryId: "1",
      middleCategoryId: "2",
      isIncome: false,
    },
  ]);
  mocks.login.mockReset().mockResolvedValue();
  mocks.categoryConfig = null;
  mocks.categorize.mockReset().mockImplementation(async ({ cashFlow }) => ({
    ...cashFlow,
    items: cashFlow.items.map((item) => ({ ...item, category: "Decided" })),
  }));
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
    { date: "2025-01-01" },
    { date: "2026-01-15" },
    { amount: 1 },
    { amount: Number.MAX_SAFE_INTEGER },
  ])("accepts the boundary %o", (override) => {
    expect(parseExpenseInput({ ...valid, ...override })).toEqual(input(override));
  });

  test.each([
    [{ requestId: "1" }, "requestId"],
    [{ date: "2026-01-16" }, "date"],
    [{ date: "2026-02-30" }, "date"],
    [{ date: "2024-12-31" }, "date"],
    [{ amount: Number.MAX_SAFE_INTEGER + 1 }, "amount"],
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

  test("does not requeue a request that is still being processed", async () => {
    let finishSend = () => {};
    mocks.submitExpense.mockImplementationOnce(async (...args: [Page, any]) => {
      await new Promise<void>((resolve) => (finishSend = resolve));
      return savesRow(...args);
    });
    const service = createService({ waitMs: 20 });
    await service.register(input());
    await vi.waitFor(() => expect(mocks.submitExpense).toHaveBeenCalled());

    await expect(service.register(input())).resolves.toMatchObject({ status: "processing" });
    expect(await saved()).toMatchObject({ status: "sending" });
    finishSend();

    await vi.waitFor(async () => expect((await saved())?.syncStatus).toBe("synced"));
    expect(mocks.submitExpense).toHaveBeenCalledOnce();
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

  const crashAfterSaving = () =>
    mocks.submitExpense.mockImplementationOnce(async (...args: [Page, any]) => {
      await savesRow(...args);
      throw new Error("browser crashed");
    });

  const requested = { category: "Category A", subCategory: "Subcategory A" };

  test.each([
    { name: "a requested category", override: requested, category: "applied", updates: 1 },
    { name: "no category", override: {}, category: "skipped", updates: 0 },
  ])(
    "finishes a registration saved before the process failed, with $name",
    async ({ override, category, updates }) => {
      crashAfterSaving();
      const service = createService();
      await expect(service.register(input(override))).resolves.toMatchObject({ status: "unknown" });

      await expect(service.register(input(override))).resolves.toMatchObject({
        status: "registered",
        category,
        sync: "synced",
      });
      expect(mocks.submitExpense).toHaveBeenCalledOnce();
      expect(mocks.updateCategory).toHaveBeenCalledTimes(updates);
      expect(mocks.notifyWebRefresh).toHaveBeenCalledOnce();
    },
  );

  test("marks only the category as failed when it disappeared before the recovery", async () => {
    crashAfterSaving();
    const service = createService();
    await service.register(input(requested));
    mocks.scrapeCategories.mockResolvedValue([]);

    await expect(service.register(input(requested))).resolves.toMatchObject({
      status: "registered",
      category: "failed",
      sync: "synced",
    });
  });

  test("does not write to Money Forward when recovering in a dry run", async () => {
    crashAfterSaving();
    const service = createService();
    await service.register(input(requested));
    process.env.DRY_RUN = "true";

    await expect(service.register(input(requested))).resolves.toMatchObject({
      status: "unknown",
      reason: "dry_run",
    });
    expect(mocks.updateCategory).not.toHaveBeenCalled();
  });

  test("does not resend after the result could not be saved", async () => {
    crashAfterSaving();
    const dbPath = process.env.DB_PATH;
    // Makes the database unreachable right after the failure.
    const service = createService({
      afterFailure: () => (process.env.DB_PATH = path.join(tempDir, "gone.db")),
    });
    await expect(service.register(input())).rejects.toThrow(DatabaseUnavailableError);
    process.env.DB_PATH = dbPath;
    expect(await saved()).toMatchObject({ status: "sending" });

    await expect(service.register(input())).resolves.toMatchObject({ status: "registered" });
    expect(mocks.submitExpense).toHaveBeenCalledOnce();
  });

  test.each([
    { added: {}, source: "なし", status: "registered", updates: 1 },
    {
      added: { accountName: "example pay " },
      source: "Example Pay",
      status: "registered",
      updates: 1,
    },
    { added: { description: "Another Store" }, source: "なし", status: "unknown", updates: 0 },
    { added: { accountName: "Card A" }, source: "なし", status: "unknown", updates: 0 },
  ])(
    "takes the new row of an unconfirmed send as $status: $added",
    async ({ added, source, status, updates }) => {
      mocks.submitExpense.mockImplementationOnce(async () => {
        mocks.rows.push(row(added));
        return { kind: "unconfirmed" };
      });

      await expect(
        createService().register(input({ ...requested, source })),
      ).resolves.toMatchObject({ status });
      expect(mocks.updateCategory).toHaveBeenCalledTimes(updates);
    },
  );

  test("trusts the single new row of an accepted send whatever its account name reads", async () => {
    mocks.submitExpense.mockImplementationOnce(async () => {
      mocks.rows.push(row({ accountName: "Card A" }));
      return { kind: "accepted" };
    });

    await expect(createService().register(input())).resolves.toMatchObject({
      status: "registered",
    });
  });

  test("processes a request that arrives while a failing run ends", async () => {
    let failFirstRun: (() => void) | undefined;
    let runs = 0;
    const service = createService({
      acquireLock: async () => {
        runs += 1;
        if (runs === 1) {
          await new Promise<void>((_, reject) => {
            failFirstRun = () => reject(new Error("unreadable lock"));
          });
        }
        return acquireCrawlerRunLock("expense", { lockPath });
      },
    });
    const first = service.register(input());
    await vi.waitFor(() => expect(failFirstRun).toBeDefined());
    const second = service.register(input({ requestId: secondId, amount: 600 }));
    await vi.waitFor(async () => expect(await saved(secondId)).toBeDefined());
    // Lets the second request reach the worker before the run fails.
    await new Promise((resolve) => setTimeout(resolve, 20));
    failFirstRun!();

    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { status: "registered" },
      { status: "registered" },
    ]);
  });

  test.each([
    { appeared: [], sends: 1 },
    { appeared: [{ description: secondId }], sends: 0 },
  ])(
    "reads Money Forward before retrying an interrupted send: $sends send(s)",
    async ({ appeared, sends }) => {
      await insert("sending", secondId, []);
      const service = createService();
      await service.resume();
      expect(await saved(secondId)).toMatchObject({ status: "unknown", reason: "interrupted" });
      for (const override of appeared) mocks.rows.push(row(override));

      await expect(
        service.register(input({ requestId: secondId, description: secondId })),
      ).resolves.toMatchObject({ status: "registered" });
      expect(mocks.submitExpense).toHaveBeenCalledTimes(sends);
    },
  );

  test.each([
    { appeared: [], status: "registered", sends: 2 },
    { appeared: [{ description: "Another Store" }], status: "unknown", sends: 1 },
    { appeared: [{}, { mfId: "other" }], status: "unknown", sends: 1 },
    { appeared: [{ accountName: "Card A" }], status: "unknown", sends: 1 },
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
    const service = createService({ deadlineMs: 1000 });

    await expect(service.register(input())).resolves.toMatchObject({ status: "unknown" });
    finishSend({ kind: "not_sent" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await saved()).toMatchObject({ status: "unknown", previousMfIds: [] });
    expect(mocks.restoreGroup).toHaveBeenCalledOnce();
    // The worker releases the lock after it has answered the request.
    await vi.waitFor(async () => (await acquireCrawlerRunLock("manual", { lockPath })).release());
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

  const unconfirmedThen = async () => {
    mocks.submitExpense.mockResolvedValueOnce({ kind: "unconfirmed" });
    const service = createService();
    await service.register(input());
    return service;
  };

  test("resends when the only matching row belongs to another registration", async () => {
    const service = await unconfirmedThen();
    await service.register(input({ requestId: secondId, allowDuplicate: true }));

    await expect(service.register(input())).resolves.toMatchObject({ status: "registered" });
    expect(mocks.submitExpense).toHaveBeenCalledTimes(3);
  });

  test("does not resend when the import took the row of an unconfirmed send", async () => {
    const service = await unconfirmedThen();
    mocks.rows.push(row());
    await recordImportedPaymentMappings(getDb(), [
      {
        sourceTransactionId: 1,
        moneyForwardTransactionId: "row-1",
        paymentDate: TODAY,
        paymentDescription: "Example Store",
        paymentAmount: 500,
      },
    ]);

    await expect(service.register(input())).resolves.toMatchObject({
      status: "unknown",
      reason: "ambiguous_existing_rows",
    });
    expect(mocks.submitExpense).toHaveBeenCalledOnce();
  });

  test("can be retried after failing before the send", async () => {
    mocks.login.mockRejectedValueOnce(new Error("login page changed"));
    const service = createService();

    await expect(service.register(input())).resolves.toMatchObject({
      status: "not_registered",
      reason: "processing_failed",
    });
    await expect(service.register(input())).resolves.toMatchObject({ status: "registered" });
    expect(mocks.submitExpense).toHaveBeenCalledOnce();
  });

  const saveOptions = (fetchedAt: string) =>
    writeFile(
      path.join(tempDir, "expense-options.json"),
      JSON.stringify({ sources: ["なし"], categories: [], fetchedAt }),
    );

  test.each([
    [{ source: "Example Pay" }, "unknown_source"],
    [{ category: "Category A", subCategory: "Subcategory A" }, "unknown_category"],
  ])("rejects %o from fresh saved options without logging in", async (override, reason) => {
    await saveOptions(new Date().toISOString());

    await expect(createService().register(input(override))).resolves.toMatchObject({
      status: "not_registered",
      reason,
    });
    expect(mocks.login).not.toHaveBeenCalled();
  });

  test("reads the live form when the saved options are stale", async () => {
    await saveOptions("2026-01-01T00:00:00Z");

    await expect(createService().register(input({ source: "Example Pay" }))).resolves.toMatchObject(
      {
        status: "registered",
      },
    );
  });

  test.each([
    {
      name: "keeps the requested category",
      override: { category: "Category A", subCategory: "Subcategory A" },
      ours: "Category A",
    },
    { name: "decides an unspecified category first", override: {}, ours: "Decided" },
  ])("$name", async ({ override, ours }) => {
    mocks.categoryConfig = {};
    mocks.rows.push(row({ mfId: "existing", description: "Another Store", amount: 100 }));

    await expect(createService().register(input(override))).resolves.toMatchObject({
      category: "applied",
    });

    const rows = await getDb().select().from(schema.transactions).all();
    expect(Object.fromEntries(rows.map((item) => [item.description, item.category]))).toEqual({
      "Example Store": ours,
      "Another Store": "Decided",
    });
    // A requested category is not decided again; otherwise the new row precedes the LLM limit.
    expect(mocks.categorize.mock.calls[0]![0].cashFlow.items[0]!.description).toBe(
      override.category ? "Another Store" : "Example Store",
    );
  });

  test("keeps the registration when setting the category fails", async () => {
    mocks.updateCategory.mockResolvedValue({ ok: false });

    await expect(
      createService().register(input({ category: "Category A", subCategory: "Subcategory A" })),
    ).resolves.toMatchObject({ status: "registered", category: "failed", sync: "synced" });
  });

  test("keeps the group periods when the group list cannot be read", async () => {
    const service = createService();
    await service.register(input());
    mocks.getAllGroups.mockResolvedValue([]);

    await expect(
      service.register(input({ requestId: secondId, allowDuplicate: true })),
    ).resolves.toMatchObject({ status: "registered", sync: "failed" });
    expect(await getDb().select().from(schema.groupCashFlowPeriods).all()).toHaveLength(1);
  });
});
