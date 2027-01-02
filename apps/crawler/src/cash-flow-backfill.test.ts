import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { insertManualExpense } from "@mf-dashboard/db/repository/manual-expenses";
import { saveScrapedDataBatch } from "@mf-dashboard/db/repository/save-scraped-data";
import { registerCashFlowRefetchMonth } from "@mf-dashboard/db/repository/transactions";
import * as schema from "@mf-dashboard/db/schema";
import {
  closeTestDb,
  createTestDb,
  createTestGroup,
  resetTestDb,
  TEST_GROUP_ID,
} from "@mf-dashboard/db/test-helpers";
import type { CashFlowItem, CashFlowSummary } from "@mf-dashboard/db/types";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { runCashFlowBackfillPhase, selectBackfillMonths } from "./cash-flow-backfill.js";
import { categorizeCashFlowMonth } from "./category-decision/categorize-cash-flow.js";
import { createCrawlerProgressReporter, type CrawlerProgressReporter } from "./crawler-progress.js";
import { info, warn } from "./logger.js";
import { captureExceptionOnce } from "./observability.js";
import {
  ensureCurrentCashFlowView,
  extractCashFlowFromPage,
  openCashFlowPage,
  readOldestSelectableMonth,
  selectCashFlowMonth,
} from "./scrapers/cash-flow-history.js";

vi.mock("./category-decision/categorize-cash-flow.js", () => ({
  categorizeCashFlowMonth: vi.fn<typeof categorizeCashFlowMonth>(),
}));
vi.mock("./logger.js", () => ({
  debug: vi.fn<(...args: unknown[]) => void>(),
  info: vi.fn<(...args: unknown[]) => void>(),
  log: vi.fn<(...args: unknown[]) => void>(),
  phase: vi.fn<(...args: unknown[]) => void>(),
  warn: vi.fn<(...args: unknown[]) => void>(),
}));
vi.mock("./observability.js", () => ({ captureExceptionOnce: vi.fn<() => void>() }));
vi.mock("./scrapers/cash-flow-history.js", () => ({
  ensureCurrentCashFlowView: vi.fn<() => Promise<void>>(),
  extractCashFlowFromPage: vi.fn<typeof extractCashFlowFromPage>(),
  openCashFlowPage: vi.fn<() => Promise<void>>(),
  readOldestSelectableMonth: vi.fn<typeof readOldestSelectableMonth>(),
  selectCashFlowMonth: vi.fn<typeof selectCashFlowMonth>(),
}));
vi.mock("./scrapers/group.js", () => ({
  NO_GROUP_ID: "0",
  isNoGroup: (groupId: string) => groupId === "0",
  switchGroup: vi.fn<() => Promise<void>>(),
}));

const ACTIVE_MONTH = "2030-06";

function periodOf(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  const lastDay = new Date(year!, monthNumber!, 0).getDate();
  return { month, periodStart: `${month}-01`, periodEnd: `${month}-${lastDay}` };
}

function item(month: string, mfId = `transaction-${month}`): CashFlowItem {
  return {
    mfId,
    date: `${month}-01`,
    amount: 100,
    type: "expense",
    description: "Service A",
    category: "Category A",
    subCategory: null,
    isTransfer: false,
    isExcludedFromCalculation: false,
  };
}

function summary(month: string, items = [item(month)]): CashFlowSummary {
  return {
    ...periodOf(month),
    isComplete: true,
    totalIncome: 0,
    totalExpense: 0,
    balance: 0,
    items,
  };
}

describe("selectBackfillMonths", () => {
  const afterEnd = (month: string) => ({
    month,
    periodEnd: periodOf(month).periodEnd,
    updatedAt: "2030-06-15T00:00:00.000Z",
  });
  const saved = (months: string[]) => ({
    periods: months.map(afterEnd),
    groupPeriods: months.map((month) => ({ groupId: "group-a", ...afterEnd(month) })),
    refetchMonths: [] as string[],
  });
  const select = (state: ReturnType<typeof saved>, oldestMonth = "2030-01") =>
    selectBackfillMonths({
      oldestMonth,
      activeAccountingMonth: ACTIVE_MONTH,
      groupIds: ["group-a"],
      state,
    });

  test("記録のない月を新しい順に選び、当月と前月は含めない", () => {
    expect(select(saved([]), "2030-02")).toEqual(["2030-04", "2030-03", "2030-02"]);
  });

  test("グループの記録だけがない月を選ぶ", () => {
    const state = saved(["2030-03", "2030-04"]);
    state.groupPeriods = state.groupPeriods.filter(({ month }) => month !== "2030-03");

    expect(select(state, "2030-03")).toEqual(["2030-03"]);
  });

  test.each(["periods", "groupPeriods"] as const)(
    "%s が期間の終了日 (日本時間) のうちに保存されていれば選ぶ",
    (key) => {
      const state = saved(["2030-03", "2030-04"]);
      // 23:59 JST on the last day, and 00:00 JST on the next one.
      state[key][0]!.updatedAt = "2030-03-31T14:59:00.000Z";
      state[key][1]!.updatedAt = "2030-04-30T15:00:00.000Z";

      expect(select(state, "2030-03")).toEqual(["2030-03"]);
    },
  );

  test("再取得の要求がある月を、前年1月より前でも選ぶ", () => {
    const months = ["2028-12", "2029-01", "2029-02"];
    const state = { ...saved(months), refetchMonths: ["2028-12"] };

    expect(
      selectBackfillMonths({
        oldestMonth: "2028-12",
        activeAccountingMonth: "2029-04",
        groupIds: ["group-a"],
        state,
      }),
    ).toEqual(["2028-12"]);
  });

  test("保存済みの月だけなら対象はない", () => {
    expect(select(saved(["2030-03", "2030-04"]), "2030-03")).toEqual([]);
  });

  test("選択欄の最古の月が前月より新しければ対象はない", () => {
    expect(select(saved([]), "2030-05")).toEqual([]);
  });
});

describe("runCashFlowBackfillPhase", () => {
  let directory: string;
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let progress: CrawlerProgressReporter;
  const page = {} as never;
  const categoryDecision = { config: {} as never, usage: { llmCallsUsed: 0 } };

  const run = (groupIds = [TEST_GROUP_ID], activeAccountingMonth = ACTIVE_MONTH) =>
    runCashFlowBackfillPhase(
      db,
      page,
      { activeAccountingMonth, groupIds },
      categoryDecision,
      progress,
    );
  const selectedMonths = () => [
    ...new Set(vi.mocked(selectCashFlowMonth).mock.calls.map(([, month]) => month)),
  ];
  const savedMonths = async () =>
    (await db.select().from(schema.cashFlowPeriods).all()).map(({ month }) => month).sort();
  const failOn = (...months: string[]) => {
    vi.mocked(extractCashFlowFromPage).mockImplementation(async (_page, period) => {
      if (months.includes(period!.month)) throw new Error("extraction failed");
      return summary(period!.month);
    });
  };

  beforeAll(async () => {
    directory = mkdtempSync(path.join(os.tmpdir(), "crawler-backfill-"));
    db = await createTestDb(`file:${path.join(directory, "test.db")}`);
  });

  afterAll(() => {
    closeTestDb(db);
    rmSync(directory, { recursive: true });
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    await resetTestDb(db);
    await createTestGroup(db);
    progress = await createCrawlerProgressReporter(path.join(directory, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2030-06-15T00:00:00.000Z",
    });
    vi.mocked(readOldestSelectableMonth).mockResolvedValue("2030-01");
    vi.mocked(selectCashFlowMonth).mockImplementation(async (_page, month) => periodOf(month));
    failOn();
    vi.mocked(categorizeCashFlowMonth).mockImplementation(async ({ cashFlow }) => cashFlow);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-15T00:00:00.000Z"));
    return () => vi.useRealTimers();
  });

  test("全体とグループを月ごとに保存し、進捗は1項目の年月を更新する", async () => {
    await expect(run()).resolves.toBe(true);

    expect(await savedMonths()).toEqual(["2030-01", "2030-02", "2030-03", "2030-04"]);
    await expect(db.select().from(schema.groupCashFlowPeriods).all()).resolves.toHaveLength(4);
    expect(progress.getState().timeline).toEqual([
      expect.objectContaining({ status: "done", metadata: { kind: "month", month: "2030-01" } }),
    ]);
    expect(info).toHaveBeenCalledWith("Backfilled 2030-04: 1 transactions, 3 months left");
    expect(categorizeCashFlowMonth).not.toHaveBeenCalled();
  });

  test("取引が0件の月も取得済みにする", async () => {
    vi.mocked(extractCashFlowFromPage).mockImplementation(async (_page, period) =>
      summary(period!.month, []),
    );

    await run();
    vi.mocked(selectCashFlowMonth).mockClear();
    await run();

    expect(await savedMonths()).toHaveLength(4);
    expect(selectCashFlowMonth).not.toHaveBeenCalled();
  });

  test("途中の月が失敗しても次の月へ進み、次の実行でその月だけを取得する", async () => {
    failOn("2030-03");

    await expect(run()).resolves.toBe(false);

    expect(await savedMonths()).toEqual(["2030-01", "2030-02", "2030-04"]);
    expect(captureExceptionOnce).toHaveBeenCalledOnce();
    expect(progress.getState().timeline).toEqual([expect.objectContaining({ status: "warning" })]);

    failOn();
    vi.mocked(selectCashFlowMonth).mockClear();
    await expect(run()).resolves.toBe(true);
    expect(selectedMonths()).toEqual(["2030-03"]);
  });

  test("3か月続けて失敗したら終える", async () => {
    failOn("2030-04", "2030-03", "2030-02");

    await expect(run()).resolves.toBe(false);

    expect(selectedMonths()).toEqual(["2030-04", "2030-03", "2030-02"]);
    expect(await savedMonths()).toEqual([]);
  });

  test("成功を挟んだ失敗は連続に数えない", async () => {
    vi.mocked(readOldestSelectableMonth).mockResolvedValue("2029-12");
    failOn("2030-04", "2030-03", "2030-01");

    await run();

    expect(selectedMonths()).toEqual(["2030-04", "2030-03", "2030-02", "2030-01", "2029-12"]);
  });

  test("月を取得した後は、家計簿を開き直して当月の表示に戻す", async () => {
    await run();

    expect(ensureCurrentCashFlowView).toHaveBeenCalledWith(page);
    expect(vi.mocked(openCashFlowPage).mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      vi.mocked(selectCashFlowMonth).mock.invocationCallOrder.at(-1)!,
    );
  });

  // The no-group view is read first, then the group view.
  const readGroupAs = (items: (month: string) => CashFlowItem[]) => {
    let reads = 0;
    vi.mocked(extractCashFlowFromPage).mockImplementation(async (_page, period) => {
      reads += 1;
      return reads % 2 === 1
        ? summary(period!.month)
        : summary(period!.month, items(period!.month));
    });
    vi.mocked(readOldestSelectableMonth).mockResolvedValue("2030-04");
  };

  test("グループの明細が全体の明細と1件も一致しない月は失敗にする", async () => {
    readGroupAs((month) => [item(month, "unknown")]);

    await expect(run()).resolves.toBe(false);

    expect(await savedMonths()).toEqual([]);
  });

  test("グループの明細の一部が全体にない場合は、件数を警告して保存する", async () => {
    readGroupAs((month) => [item(month), item(month, "unknown")]);

    await expect(run()).resolves.toBe(true);

    expect(await savedMonths()).toEqual(["2030-04"]);
    expect(warn).toHaveBeenCalledWith(
      "Skipped 1 group cash flow items absent from the no-group view",
    );
  });

  test("失敗した月の保存済みデータと再取得の要求は残る", async () => {
    await saveScrapedDataBatch(db, {
      groupOnlyData: [],
      historyMonths: [{ month: "2030-04", items: [item("2030-04", "existing")] }],
    });
    await registerCashFlowRefetchMonth(db, "2030-04");
    // The group view fails after the no-group view was read.
    let reads = 0;
    vi.mocked(extractCashFlowFromPage).mockImplementation(async (_page, period) => {
      reads += 1;
      if (reads === 2) throw new Error("group extraction failed");
      return summary(period!.month);
    });

    await run();

    const rows = await db.select().from(schema.transactions).all();
    expect(rows.filter(({ date }) => date.startsWith("2030-04"))).toEqual([
      expect.objectContaining({ mfId: "existing" }),
    ]);
    await expect(db.select().from(schema.cashFlowRefetchMonths).all()).resolves.toHaveLength(1);
  });

  test("保存済みの取引がある月を空の結果で置き換えない", async () => {
    await saveScrapedDataBatch(db, {
      groupOnlyData: [],
      historyMonths: [{ month: "2030-04", items: [item("2030-04", "existing")] }],
    });
    vi.mocked(extractCashFlowFromPage).mockImplementation(async (_page, period) =>
      summary(period!.month, []),
    );

    await expect(run()).resolves.toBe(false);

    await expect(db.select().from(schema.transactions).all()).resolves.toEqual([
      expect.objectContaining({ mfId: "existing" }),
    ]);
  });

  test("支出登録が待っていれば残りを次の実行に回す", async () => {
    vi.mocked(extractCashFlowFromPage).mockImplementation(async (_page, period) => {
      if (period!.month === "2030-04") {
        await insertManualExpense(db, {
          requestId: "request-a",
          date: "2030-06-01",
          amount: 100,
          description: "Service A",
          source: "Account A",
          allowDuplicate: false,
          status: "queued",
          categoryStatus: "skipped",
          syncStatus: "pending",
        });
      }
      return summary(period!.month);
    });

    await expect(run([])).resolves.toBe(true);

    expect(await savedMonths()).toEqual(["2030-04"]);
  });

  test("カテゴリを判定するのは前年1月以降の再取得の月だけ", async () => {
    vi.mocked(readOldestSelectableMonth).mockResolvedValue("2028-12");
    await registerCashFlowRefetchMonth(db, "2029-01");
    await registerCashFlowRefetchMonth(db, "2028-12");

    await run([]);

    expect(categorizeCashFlowMonth).toHaveBeenCalledOnce();
    expect(categorizeCashFlowMonth).toHaveBeenCalledWith(
      expect.objectContaining({ cashFlow: summary("2029-01") }),
    );
    await expect(db.select().from(schema.cashFlowRefetchMonths).all()).resolves.toEqual([]);
  });

  test("選択欄の最古の月を読めなければ失敗として報告する", async () => {
    const failure = new Error("no month items");
    vi.mocked(readOldestSelectableMonth).mockRejectedValue(failure);

    await expect(run()).resolves.toBe(false);

    expect(captureExceptionOnce).toHaveBeenCalledWith(failure);
    expect(selectCashFlowMonth).not.toHaveBeenCalled();
    expect(progress.getState().timeline).toEqual([]);
  });
});
