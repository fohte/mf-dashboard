import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hasGroupCashFlowPeriod } from "@mf-dashboard/db/repository/group-cash-flow";
import { saveScrapedDataBatch } from "@mf-dashboard/db/repository/save-scraped-data";
import {
  getOldestCashFlowRefetchMonth,
  hasCashFlowPeriod,
} from "@mf-dashboard/db/repository/transactions";
import type { CashFlowSummary } from "@mf-dashboard/db/types";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { categorizeCashFlowMonth } from "./category-decision/categorize-cash-flow.js";
import {
  getDebugScreenshotPath,
  handleCrawlerFailure,
  loadCrawlerConfig,
  runNotificationPhase,
  runCashFlowHistoryPhase,
  runInstitutionCategoryPhase,
  runSavePhase,
  runScrapePhase,
  type CategoryDecisionRuntime,
} from "./crawler-phases.js";
import { createCrawlerProgressReporter } from "./crawler-progress.js";
import { buildGroupOnlyScrapedData, buildScrapedData } from "./data-builder.js";
import { getHistoryMaxMonths } from "./history-months.js";
import { warn } from "./logger.js";
import { sendFailureNotifications, sendSuccessNotifications } from "./notification.js";
import { captureExceptionOnce } from "./observability.js";
import { scrapeAllGroups, type ScrapeResult } from "./scraper.js";
import { scrapeCashFlowHistory } from "./scrapers/cash-flow-history.js";
import { switchGroup } from "./scrapers/group.js";
import { scrapeInstitutionCategories } from "./scrapers/institution-categories.js";

vi.mock("./category-decision/categorize-cash-flow.js", () => ({
  categorizeCashFlowMonth: vi.fn<() => Promise<CashFlowSummary>>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  mkdir: vi.fn<typeof import("node:fs/promises").mkdir>(),
}));

vi.mock("./data-builder.js", () => ({
  buildScrapedData: vi.fn<() => { kind: string }>(() => ({ kind: "full" })),
  buildGroupOnlyScrapedData: vi.fn<() => { kind: string }>(() => ({ kind: "group-only" })),
}));

vi.mock("./logger.js", () => ({
  debug: vi.fn<(...args: unknown[]) => void>(),
  error: vi.fn<(...args: unknown[]) => void>(),
  info: vi.fn<(...args: unknown[]) => void>(),
  log: vi.fn<(...args: unknown[]) => void>(),
  phase: vi.fn<(...args: unknown[]) => void>(),
  warn: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock("./notification.js", () => ({
  sendFailureNotifications: vi.fn<() => Promise<void>>(),
  sendSuccessNotifications: vi.fn<() => Promise<void>>(),
}));

vi.mock("./observability.js", () => ({
  captureExceptionOnce: vi.fn<() => void>(),
}));

vi.mock("@mf-dashboard/db/repository/accounts", () => ({
  updateAccountCategory: vi.fn<() => Promise<void>>(),
}));

vi.mock("@mf-dashboard/db/repository/group-cash-flow", () => ({
  hasGroupCashFlowPeriod: vi.fn<() => Promise<boolean>>(),
}));

vi.mock("@mf-dashboard/db/repository/save-scraped-data", () => ({
  saveScrapedDataBatch: vi.fn<() => Promise<number[]>>(),
}));

vi.mock("@mf-dashboard/db/repository/transactions", () => ({
  getOldestCashFlowRefetchMonth: vi.fn<() => Promise<string | null>>(),
  hasCashFlowPeriod: vi.fn<() => Promise<boolean>>(),
}));

vi.mock("./scrapers/cash-flow-history.js", () => ({
  scrapeCashFlowHistory: vi.fn<() => Promise<Array<{ month: string; data: CashFlowSummary }>>>(),
}));

vi.mock("./scrapers/group.js", () => ({
  NO_GROUP_ID: "0",
  isNoGroup: (groupId: string) => groupId === "0",
  switchGroup: vi.fn<() => Promise<void>>(),
}));

vi.mock("./scrapers/institution-categories.js", () => ({
  scrapeInstitutionCategories: vi.fn<() => Promise<Map<string, string>>>(),
}));
vi.mock("./scraper.js", () => ({ scrapeAllGroups: vi.fn<() => Promise<ScrapeResult>>() }));

function cashFlow(month: string, description: string): CashFlowSummary {
  const [year, monthNumber] = month.split("-").map(Number);
  const lastDay = new Date(year!, monthNumber!, 0).getDate();
  return {
    month,
    periodStart: `${month}-01`,
    periodEnd: `${month}-${String(lastDay).padStart(2, "0")}`,
    isComplete: true,
    totalIncome: 0,
    totalExpense: 1200,
    balance: -1200,
    items: [
      {
        mfId: `${month}-${description}`,
        date: `${month}-01`,
        amount: 1200,
        type: "expense",
        accountName: "Account A",
        description,
        category: "未分類",
        subCategory: null,
        isTransfer: false,
        isExcludedFromCalculation: false,
      },
    ],
  };
}

function categoryDecisionRuntime(): CategoryDecisionRuntime {
  return {
    config: {
      llm: { enabled: false, maxPerRun: 5, minConfidence: 0.65 },
      rules: [{ descriptionContains: "Service A", category: "食費", subCategory: "食料品" }],
    },
    usage: { llmCallsUsed: 0 },
  };
}

function scrapeResult(cashFlowSummary: CashFlowSummary): ScrapeResult {
  return {
    defaultGroup: null,
    globalData: {
      registeredAccounts: { accounts: [] },
      portfolio: { items: [], totalAssets: 0 },
      liabilities: { items: [], totalLiabilities: 0 },
      cashFlow: cashFlowSummary,
      refreshResult: null,
    },
    groupDataList: [
      {
        group: { id: "0", name: "グループ選択なし", isCurrent: false },
        registeredAccounts: { accounts: [] },
        assetHistory: { points: [] },
        spendingTargets: null,
        summary: {
          totalAssets: "0",
          dailyChange: "0",
          dailyChangePercent: "0%",
          monthlyChange: "0",
          monthlyChangePercent: "0%",
        },
        items: [],
      },
      {
        group: { id: "group-a", name: "Group A", isCurrent: true },
        registeredAccounts: { accounts: [] },
        assetHistory: { points: [] },
        spendingTargets: null,
        summary: {
          totalAssets: "0",
          dailyChange: "0",
          dailyChangePercent: "0%",
          monthlyChange: "0",
          monthlyChangePercent: "0%",
        },
        items: [],
      },
    ],
  };
}

beforeEach(() => {
  vi.mocked(captureExceptionOnce).mockClear();
  vi.mocked(sendFailureNotifications).mockReset().mockResolvedValue(undefined);
  vi.mocked(categorizeCashFlowMonth).mockReset();
  vi.mocked(warn).mockReset();
  vi.mocked(buildScrapedData).mockClear();
  vi.mocked(buildGroupOnlyScrapedData).mockClear();
  vi.mocked(saveScrapedDataBatch).mockReset();
  vi.mocked(saveScrapedDataBatch).mockResolvedValue([]);
  vi.mocked(hasGroupCashFlowPeriod).mockReset();
  vi.mocked(hasGroupCashFlowPeriod).mockResolvedValue(true);
  vi.mocked(hasCashFlowPeriod).mockReset();
  vi.mocked(getOldestCashFlowRefetchMonth).mockReset().mockResolvedValue(null);
  vi.mocked(scrapeCashFlowHistory).mockReset();
  vi.mocked(scrapeInstitutionCategories).mockReset();
  vi.mocked(switchGroup).mockReset();
});

describe("runInstitutionCategoryPhase", () => {
  test("全口座の公式カテゴリを取得するためグループ未選択へ切り替える", async () => {
    const page = {};
    const categoryMap = new Map([["account-a", "銀行"]]);
    vi.mocked(scrapeInstitutionCategories).mockResolvedValue(categoryMap);

    await expect(
      runInstitutionCategoryPhase(page as Parameters<typeof runInstitutionCategoryPhase>[0]),
    ).resolves.toBe(categoryMap);

    expect(switchGroup).toHaveBeenCalledWith(page, "0");
    expect(scrapeInstitutionCategories).toHaveBeenCalledWith(page);
    expect(vi.mocked(switchGroup).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(scrapeInstitutionCategories).mock.invocationCallOrder[0]!,
    );
  });
});

describe("runScrapePhase", () => {
  test("既定グループ設定をscrapeAllGroupsへ渡す", async () => {
    const page = {};
    const progress = {};
    const result: ScrapeResult = {
      defaultGroup: null,
      groupDataList: [],
      globalData: {
        registeredAccounts: { accounts: [] },
        portfolio: { items: [], totalAssets: 0 },
        liabilities: { items: [], totalLiabilities: 0 },
        cashFlow: { month: "2026-07", totalIncome: 0, totalExpense: 0, balance: 0, items: [] },
        refreshResult: null,
      },
    };
    vi.mocked(scrapeAllGroups).mockResolvedValueOnce(result);

    await expect(
      runScrapePhase(
        page as Parameters<typeof runScrapePhase>[0],
        { skipRefresh: false, defaultGroupName: "Group A" },
        progress as Parameters<typeof runScrapePhase>[2],
      ),
    ).resolves.toBe(result);

    expect(scrapeAllGroups).toHaveBeenCalledWith(page, progress, {
      skipRefresh: false,
      defaultGroupName: "Group A",
    });
  });
});

describe("loadCrawlerConfig", () => {
  test("DBがある場合はmonth modeを既定にする", () => {
    const config = loadCrawlerConfig(
      {},
      () => true,
      () => true,
    );

    expect(config.scrapeMode).toBe("month");
    expect(config.isHistoryMode).toBe(false);
    expect(config.authState).toBe("configured");
  });

  test("DBがない場合はhistory modeを既定にする", () => {
    const config = loadCrawlerConfig(
      {},
      () => false,
      () => false,
    );

    expect(config.scrapeMode).toBe("history");
    expect(config.isHistoryMode).toBe(true);
    expect(config.authState).toBe("none");
  });

  test("環境変数の指定を優先する", () => {
    const env: NodeJS.ProcessEnv = {
      CLEANUP_GROUPS: "true",
      DEFAULT_GROUP_NAME: "Group A",
      DB_PATH: "/tmp/test.db",
      DEBUG: "true",
      HEADED: "true",
      SCRAPE_MODE: "history",
      SKIP_REFRESH: "true",
    };

    const config = loadCrawlerConfig(
      env,
      (filePath) => filePath === "/tmp/test.db",
      () => false,
    );

    expect(config.skipRefresh).toBe(true);
    expect(config.cleanupGroups).toBe(true);
    expect(config.defaultGroupName).toBe("Group A");
    expect(config.dbPath).toBe("/tmp/test.db");
    expect(config.dbExists).toBe(true);
    expect(config.scrapeMode).toBe("history");
    expect(config.isHistoryMode).toBe(true);
    expect(config.isDebug).toBe(true);
    expect(config.isHeaded).toBe(true);
  });

  test("空の既定グループ設定は未設定として扱う", () => {
    const config = loadCrawlerConfig(
      { DEFAULT_GROUP_NAME: "" },
      () => false,
      () => false,
    );

    expect(config.defaultGroupName).toBeUndefined();
  });
});

describe("getDebugScreenshotPath", () => {
  test("debug directory配下のerror画像パスを返す", () => {
    const debugDir = path.join("/tmp", "apps", "crawler", "debug");

    expect(getDebugScreenshotPath(1234567890, debugDir)).toBe(
      path.join(debugDir, "error-1234567890.png"),
    );
  });
});

describe("runNotificationPhase", () => {
  test("reports a failure that the notification phase handles", async () => {
    const failure = new Error("notification unavailable");
    vi.mocked(sendSuccessNotifications).mockRejectedValueOnce(failure);

    await expect(runNotificationPhase([], null)).resolves.toBe(failure);

    expect(captureExceptionOnce).toHaveBeenCalledWith(failure);
  });
});

describe("handleCrawlerFailure", () => {
  test("does not report a debug screenshot failure as a second crawler failure", async () => {
    const primaryFailure = new Error("crawler failed");
    const screenshotFailure = new Error("screenshot unavailable");
    const page = {
      screenshot: vi.fn<() => Promise<Buffer>>().mockRejectedValue(screenshotFailure),
    };

    await handleCrawlerFailure(primaryFailure, page as never, { isDebug: true });

    expect(sendFailureNotifications).toHaveBeenCalledWith(primaryFailure);
    expect(captureExceptionOnce).not.toHaveBeenCalled();
  });
});

describe("runSavePhase", () => {
  test("カテゴリ決定が有効な場合は保存前に当月cash flowを分類する", async () => {
    const page = {};
    const db = {};
    const originalCashFlow = cashFlow("2026-06", "Service A");
    const categorizedCashFlow = {
      ...originalCashFlow,
      items: [
        {
          ...originalCashFlow.items[0]!,
          category: "食費",
          subCategory: "食料品",
        },
      ],
    };
    const categoryDecision = categoryDecisionRuntime();
    vi.mocked(categorizeCashFlowMonth).mockResolvedValue(categorizedCashFlow);

    await runSavePhase(
      db as Parameters<typeof runSavePhase>[0],
      page as Parameters<typeof runSavePhase>[1],
      scrapeResult(originalCashFlow),
      categoryDecision,
    );

    expect(switchGroup).toHaveBeenCalledWith(page, "0");
    expect(categorizeCashFlowMonth).toHaveBeenCalledWith({
      page,
      db,
      cashFlow: originalCashFlow,
      config: categoryDecision.config,
      usage: categoryDecision.usage,
    });
    expect(buildScrapedData).toHaveBeenCalledWith(
      expect.objectContaining({ cashFlow: categorizedCashFlow }),
      expect.objectContaining({ group: expect.objectContaining({ id: "0" }) }),
    );
    expect(saveScrapedDataBatch).toHaveBeenCalledWith(db, {
      cleanupGroupIds: undefined,
      fullData: { kind: "full" },
      groupOnlyData: [{ kind: "group-only" }],
      historyMonths: [],
      groupCashFlowPeriods: [],
      institutionCategories: undefined,
    });
  });

  test("履歴側で分類済みの場合は当月cash flowを二重分類しない", async () => {
    const originalCashFlow = cashFlow("2026-06", "Service A");

    await runSavePhase(
      {} as Parameters<typeof runSavePhase>[0],
      {} as Parameters<typeof runSavePhase>[1],
      scrapeResult(originalCashFlow),
      categoryDecisionRuntime(),
      [{ items: originalCashFlow.items, month: originalCashFlow.month }],
    );

    expect(categorizeCashFlowMonth).not.toHaveBeenCalled();
    expect(buildScrapedData).toHaveBeenCalledWith(
      expect.objectContaining({ cashFlow: originalCashFlow }),
      expect.anything(),
    );
  });
});

describe("runCashFlowHistoryPhase", () => {
  test("month modeでも遅延反映を取り込むため当月と直前期間を再取得する", async () => {
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);
    const publishHistory = vi.fn<() => Promise<number[]>>().mockResolvedValue([]);

    await runCashFlowHistoryPhase(
      {} as Parameters<typeof runCashFlowHistoryPhase>[0],
      {} as Parameters<typeof runCashFlowHistoryPhase>[1],
      { isHistoryMode: false },
      undefined,
      undefined,
      publishHistory,
    );

    expect(scrapeCashFlowHistory).toHaveBeenCalledWith(expect.anything(), 2, expect.anything());
    expect(hasCashFlowPeriod).not.toHaveBeenCalled();
    expect(publishHistory).toHaveBeenCalledWith([], []);
  });

  test.each([false, true])(
    "再取得対象月までの範囲を history mode=%s でも取得する",
    async (isHistoryMode) => {
      vi.mocked(getOldestCashFlowRefetchMonth).mockResolvedValue("2026-04");
      vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
      vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

      await runCashFlowHistoryPhase({} as never, {} as never, {
        isHistoryMode,
        activeAccountingMonth: "2026-07",
      });

      expect(scrapeCashFlowHistory).toHaveBeenCalledWith(expect.anything(), 4, expect.anything());
    },
  );

  test("履歴の欠損期間が再取得対象より新しくても再取得対象までの範囲を保つ", async () => {
    vi.mocked(getOldestCashFlowRefetchMonth).mockResolvedValue("2026-04");
    vi.mocked(hasCashFlowPeriod).mockImplementation(async (_db, month) => month !== "2026-05");
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

    await runCashFlowHistoryPhase({} as never, {} as never, {
      isHistoryMode: true,
      activeAccountingMonth: "2026-07",
    });

    expect(scrapeCashFlowHistory).toHaveBeenCalledWith(expect.anything(), 4, expect.anything());
  });

  test("当月の再取得要求は通常の2か月範囲で処理する", async () => {
    vi.mocked(getOldestCashFlowRefetchMonth).mockResolvedValue("2026-07");
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

    await runCashFlowHistoryPhase({} as never, {} as never, {
      isHistoryMode: false,
      activeAccountingMonth: "2026-07",
    });

    expect(scrapeCashFlowHistory).toHaveBeenCalledWith(expect.anything(), 2, expect.anything());
  });

  test("取得上限と同じ月の再取得要求は上限まで範囲を広げる", async () => {
    vi.mocked(getOldestCashFlowRefetchMonth).mockResolvedValue("2025-01");
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

    await runCashFlowHistoryPhase({} as never, {} as never, {
      isHistoryMode: false,
      activeAccountingMonth: "2026-07",
    });

    expect(getOldestCashFlowRefetchMonth).toHaveBeenCalledWith(expect.anything(), "2025-01");
    expect(scrapeCashFlowHistory).toHaveBeenCalledWith(expect.anything(), 19, expect.anything());
  });

  test("取得上限より1か月古い再取得要求は範囲を広げない", async () => {
    vi.mocked(getOldestCashFlowRefetchMonth).mockResolvedValue(null);
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

    await runCashFlowHistoryPhase({} as never, {} as never, {
      isHistoryMode: false,
      activeAccountingMonth: "2026-07",
    });

    expect(getOldestCashFlowRefetchMonth).toHaveBeenCalledWith(expect.anything(), "2025-01");
    expect(scrapeCashFlowHistory).toHaveBeenCalledWith(expect.anything(), 2, expect.anything());
  });

  test("history modeで既存期間が揃っていても当月と直前期間を再取得する", async () => {
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

    await runCashFlowHistoryPhase({} as never, {} as never, { isHistoryMode: true });

    expect(scrapeCashFlowHistory).toHaveBeenCalledWith({}, 2, expect.any(Object));
  });

  test("締め日後は現在の会計期間月を起点に未取得期間を探す", async () => {
    vi.mocked(hasCashFlowPeriod).mockImplementation(async (_db, month) => month !== "2026-07");
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

    await runCashFlowHistoryPhase({} as never, {} as never, {
      isHistoryMode: true,
      activeAccountingMonth: "2026-09",
    });

    expect(hasCashFlowPeriod).toHaveBeenCalledWith({}, "2026-07");
    expect(scrapeCashFlowHistory).toHaveBeenCalledWith({}, 3, expect.any(Object));
  });

  test("履歴モードではgroupに未取得月があればその月まで取得する", async () => {
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
    vi.mocked(hasGroupCashFlowPeriod).mockImplementation(
      async (_db, groupId, month) => !(groupId === "group-a" && month === "2026-07"),
    );
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);
    const publishHistory = vi.fn<() => Promise<number[]>>().mockResolvedValue([]);

    await runCashFlowHistoryPhase(
      {} as never,
      {} as never,
      { isHistoryMode: true, activeAccountingMonth: "2026-09" },
      undefined,
      undefined,
      publishHistory,
      ["0", "group-a"],
    );

    expect(hasGroupCashFlowPeriod).toHaveBeenCalledWith({}, "group-a", "2026-07");
    expect(scrapeCashFlowHistory).toHaveBeenCalledTimes(2);
    expect(scrapeCashFlowHistory).toHaveBeenNthCalledWith(1, {}, 3, expect.anything());
    expect(scrapeCashFlowHistory).toHaveBeenNthCalledWith(2, {}, 3);
  });

  test("history modeでは未取得の最古会計期間まで取得する", async () => {
    const now = new Date("2026-08-31T14:59:59.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(false);
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([]);

    try {
      await runCashFlowHistoryPhase({} as never, {} as never, { isHistoryMode: true });
      expect(scrapeCashFlowHistory).toHaveBeenCalledWith(
        {},
        getHistoryMaxMonths(now),
        expect.any(Object),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("初期 navigation 失敗を対象月 step に記録する", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "crawler-history-setup-failure-"));
    try {
      const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
        id: "run-a",
        source: "test",
        startedAt: "2026-07-01T00:00:00.000Z",
      });
      vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
      vi.mocked(switchGroup).mockRejectedValueOnce(new Error("navigation failed"));

      await expect(
        runCashFlowHistoryPhase(
          {} as never,
          {} as never,
          { isHistoryMode: true },
          undefined,
          progress,
        ),
      ).rejects.toThrow("navigation failed");

      expect(progress.getState().timeline).toEqual([
        expect.objectContaining({
          step: "cash_flow_history",
          status: "failed",
          metadata: expect.objectContaining({
            kind: "month",
            month: expect.stringMatching(/^\d{4}-\d{2}$/),
          }),
        }),
      ]);
      expect(scrapeCashFlowHistory).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("表示月と抽出月が異なっても開始済み month step を完了する", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "crawler-history-month-key-"));
    try {
      const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
        id: "run-a",
        source: "test",
        startedAt: "2026-07-01T00:00:00.000Z",
      });
      const monthData = cashFlow("2026-05", "Service A");
      vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
      vi.mocked(scrapeCashFlowHistory).mockImplementation(async (_page, _months, callbacks) => {
        await callbacks?.onMonthStart?.("2026-06");
        return [{ month: "2026-05", progressMonth: "2026-06", data: monthData }];
      });
      vi.mocked(saveScrapedDataBatch).mockResolvedValue([1]);

      await runCashFlowHistoryPhase(
        {} as never,
        {} as never,
        { isHistoryMode: true },
        undefined,
        progress,
      );

      expect(progress.getState().timeline).toEqual([
        expect.objectContaining({
          status: "done",
          metadata: { kind: "month", month: "2026-06" },
        }),
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("後続月の取得失敗時に未保存の月 step をすべて failed にする", async () => {
    const page = {};
    const db = {};
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "crawler-history-later-failure-"));
    try {
      const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
        id: "run-a",
        source: "test",
        startedAt: "2026-07-01T00:00:00.000Z",
      });
      vi.mocked(hasCashFlowPeriod).mockResolvedValue(false);
      vi.mocked(scrapeCashFlowHistory).mockImplementation(async (_page, _months, callbacks) => {
        await callbacks?.onMonthStart?.("2026-06");
        await callbacks?.onMonthComplete?.("2026-06");
        await callbacks?.onMonthStart?.("2026-05");
        const failure = new Error("history page unavailable");
        await callbacks?.onMonthFailure?.("2026-05", failure);
        throw failure;
      });

      await expect(
        runCashFlowHistoryPhase(
          db as Parameters<typeof runCashFlowHistoryPhase>[0],
          page as Parameters<typeof runCashFlowHistoryPhase>[1],
          { isHistoryMode: true },
          undefined,
          progress,
        ),
      ).rejects.toThrow("history page unavailable");

      expect(progress.getState().timeline).toEqual([
        expect.objectContaining({
          status: "failed",
          metadata: { kind: "month", month: "2026-06" },
        }),
        expect.objectContaining({
          status: "failed",
          metadata: { kind: "month", month: "2026-05" },
        }),
      ]);
      expect(saveScrapedDataBatch).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("履歴月の保存失敗を対象月の failed step にする", async () => {
    const page = {};
    const db = {};
    const monthData = cashFlow("2026-06", "Service A");
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "crawler-history-failure-"));
    try {
      const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
        id: "run-a",
        source: "test",
        startedAt: "2026-07-01T00:00:00.000Z",
      });
      vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
      vi.mocked(scrapeCashFlowHistory).mockImplementation(async (_page, _months, callbacks) => {
        await callbacks?.onMonthStart?.("2026-06");
        return [{ month: "2026-06", data: monthData }];
      });
      vi.mocked(saveScrapedDataBatch).mockRejectedValue(new Error("database unavailable"));

      await expect(
        runCashFlowHistoryPhase(
          db as Parameters<typeof runCashFlowHistoryPhase>[0],
          page as Parameters<typeof runCashFlowHistoryPhase>[1],
          { isHistoryMode: true },
          undefined,
          progress,
        ),
      ).rejects.toThrow("database unavailable");

      expect(progress.getState().timeline).toEqual([
        expect.objectContaining({
          step: "cash_flow_history",
          status: "failed",
          metadata: { kind: "month", month: "2026-06" },
        }),
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("history mode の各対象月を YYYY-MM metadata として記録する", async () => {
    const page = {};
    const db = {};
    const monthData = cashFlow("2026-06", "Service A");
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "crawler-history-progress-"));
    try {
      const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
        id: "run-a",
        source: "test",
        startedAt: "2026-07-01T00:00:00.000Z",
      });
      vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
      vi.mocked(scrapeCashFlowHistory).mockImplementation(async (_page, _months, callbacks) => {
        await callbacks?.onMonthStart?.("2026-06");
        await callbacks?.onMonthComplete?.("2026-06");
        return [{ month: "2026-06", data: monthData }];
      });
      vi.mocked(saveScrapedDataBatch).mockResolvedValue([1]);

      await runCashFlowHistoryPhase(
        db as Parameters<typeof runCashFlowHistoryPhase>[0],
        page as Parameters<typeof runCashFlowHistoryPhase>[1],
        { isHistoryMode: true },
        undefined,
        progress,
      );

      expect(progress.getState().timeline).toEqual([
        expect.objectContaining({
          step: "cash_flow_history",
          status: "done",
          metadata: { kind: "month", month: "2026-06" },
        }),
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("カテゴリ決定が有効な場合は履歴月を分類してから取引保存する", async () => {
    const page = {};
    const db = {};
    const originalCashFlow = cashFlow("2026-06", "Service A");
    const categorizedCashFlow = {
      ...originalCashFlow,
      items: [
        {
          ...originalCashFlow.items[0]!,
          category: "食費",
          subCategory: "食料品",
        },
      ],
    };
    const categoryDecision = categoryDecisionRuntime();
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
    vi.mocked(scrapeCashFlowHistory).mockResolvedValue([
      { month: "2026-06", data: originalCashFlow },
    ]);
    vi.mocked(categorizeCashFlowMonth).mockResolvedValue(categorizedCashFlow);
    vi.mocked(saveScrapedDataBatch).mockResolvedValue([1]);

    await runCashFlowHistoryPhase(
      db as Parameters<typeof runCashFlowHistoryPhase>[0],
      page as Parameters<typeof runCashFlowHistoryPhase>[1],
      { isHistoryMode: true },
      categoryDecision,
    );

    expect(categorizeCashFlowMonth).toHaveBeenCalledWith({
      page,
      db,
      cashFlow: originalCashFlow,
      config: categoryDecision.config,
      usage: categoryDecision.usage,
    });
    expect(saveScrapedDataBatch).toHaveBeenCalledWith(db, {
      groupOnlyData: [],
      historyMonths: [
        {
          dateRange: { from: "2026-06-01", to: "2026-06-30" },
          isComplete: true,
          items: categorizedCashFlow.items,
          month: "2026-06",
        },
      ],
      groupCashFlowPeriods: [],
    });
  });

  test("group viewからno-groupにないIDを除き件数だけ警告する", async () => {
    const page = {};
    const db = {};
    const noGroupCashFlow = cashFlow("2026-06", "Global item A");
    const groupCashFlow = {
      ...cashFlow("2026-06", "Group item A"),
      items: [
        {
          ...noGroupCashFlow.items[0]!,
          type: "expense" as const,
          category: "Group Category A",
          subCategory: "Group Subcategory A",
          isTransfer: false,
          isExcludedFromCalculation: true,
        },
        {
          ...noGroupCashFlow.items[0]!,
          mfId: "group-only-a",
        },
      ],
    };
    let scrapeIndex = 0;
    vi.mocked(getOldestCashFlowRefetchMonth).mockResolvedValue("2026-05");
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
    vi.mocked(scrapeCashFlowHistory).mockImplementation(async () => {
      scrapeIndex += 1;
      return [
        {
          month: "2026-06",
          data: scrapeIndex === 1 ? noGroupCashFlow : groupCashFlow,
        },
      ];
    });
    const publishHistory = vi.fn<() => Promise<number[]>>().mockResolvedValue([1]);

    await runCashFlowHistoryPhase(
      db as Parameters<typeof runCashFlowHistoryPhase>[0],
      page as Parameters<typeof runCashFlowHistoryPhase>[1],
      { isHistoryMode: false, activeAccountingMonth: "2026-07" },
      undefined,
      undefined,
      publishHistory,
      ["0", "group-a"],
    );

    expect(switchGroup).toHaveBeenNthCalledWith(1, page, "0");
    expect(switchGroup).toHaveBeenNthCalledWith(2, page, "group-a");
    expect(scrapeCashFlowHistory).toHaveBeenCalledTimes(2);
    expect(scrapeCashFlowHistory).toHaveBeenNthCalledWith(1, page, 3, expect.anything());
    expect(scrapeCashFlowHistory).toHaveBeenNthCalledWith(2, page, 3);
    expect(publishHistory).toHaveBeenCalledWith(
      [expect.objectContaining({ month: "2026-06" })],
      [
        expect.objectContaining({
          groupId: "group-a",
          month: "2026-06",
          isComplete: true,
          items: [
            expect.objectContaining({
              mfId: "2026-06-Global item A",
              type: "expense",
              category: "Group Category A",
              subCategory: "Group Subcategory A",
              isTransfer: false,
              isExcludedFromCalculation: true,
            }),
          ],
        }),
      ],
    );
    expect(warn).toHaveBeenCalledWith(
      "Skipped 1 group cash flow items absent from the no-group view",
    );
  });

  test("no-group分類後にgroup viewを取得し表示分類をそのまま保存する", async () => {
    const page = {};
    const db = {};
    const noGroupCashFlow = cashFlow("2026-06", "Global item A");
    const groupCashFlow = {
      ...cashFlow("2026-06", "Group item A"),
      items: [
        {
          ...noGroupCashFlow.items[0]!,
          type: "transfer" as const,
          category: "Group Category A",
          subCategory: "Group Subcategory A",
          isTransfer: true,
          isExcludedFromCalculation: true,
        },
      ],
    };
    let scrapeIndex = 0;
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
    vi.mocked(scrapeCashFlowHistory).mockImplementation(async () => {
      scrapeIndex += 1;
      return [{ month: "2026-06", data: scrapeIndex === 1 ? noGroupCashFlow : groupCashFlow }];
    });
    vi.mocked(categorizeCashFlowMonth).mockImplementation(async ({ cashFlow: value }) => ({
      ...value,
      items: value.items.map((item) => ({
        ...item,
        category: "Updated Category A",
        subCategory: "Updated Subcategory A",
      })),
    }));
    const publishHistory = vi.fn<() => Promise<number[]>>().mockResolvedValue([1]);
    const categoryDecision = categoryDecisionRuntime();

    await runCashFlowHistoryPhase(
      db as Parameters<typeof runCashFlowHistoryPhase>[0],
      page as Parameters<typeof runCashFlowHistoryPhase>[1],
      { isHistoryMode: false },
      categoryDecision,
      undefined,
      publishHistory,
      ["0", "group-a"],
    );

    expect(categorizeCashFlowMonth).toHaveBeenCalledOnce();
    expect(categorizeCashFlowMonth).toHaveBeenCalledWith({
      page,
      db,
      cashFlow: noGroupCashFlow,
      config: categoryDecision.config,
      usage: categoryDecision.usage,
    });
    expect(vi.mocked(categorizeCashFlowMonth).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(scrapeCashFlowHistory).mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(categorizeCashFlowMonth).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(scrapeCashFlowHistory).mock.invocationCallOrder[1]!,
    );
    expect(publishHistory).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          month: "2026-06",
          items: [
            expect.objectContaining({
              category: "Updated Category A",
              subCategory: "Updated Subcategory A",
            }),
          ],
        }),
      ],
      [
        expect.objectContaining({
          groupId: "group-a",
          month: "2026-06",
          items: [
            expect.objectContaining({
              mfId: "2026-06-Global item A",
              type: "transfer",
              category: "Group Category A",
              subCategory: "Group Subcategory A",
              isTransfer: true,
              isExcludedFromCalculation: true,
            }),
          ],
        }),
      ],
    );
  });

  test.each([
    { name: "different month", groupMonths: ["2026-05"] },
    { name: "missing month", groupMonths: [] },
  ])("groupの$nameでは保存せず中断する", async ({ groupMonths }) => {
    const noGroupCashFlow = cashFlow("2026-06", "Global item A");
    let scrapeIndex = 0;
    vi.mocked(hasCashFlowPeriod).mockResolvedValue(true);
    vi.mocked(scrapeCashFlowHistory).mockImplementation(async () => {
      scrapeIndex += 1;
      return scrapeIndex === 1
        ? [{ month: "2026-06", data: noGroupCashFlow }]
        : groupMonths.map((month) => ({ month, data: cashFlow(month, "Group item A") }));
    });
    const publishHistory = vi.fn<() => Promise<number[]>>().mockResolvedValue([1]);

    await expect(
      runCashFlowHistoryPhase(
        {} as Parameters<typeof runCashFlowHistoryPhase>[0],
        {} as Parameters<typeof runCashFlowHistoryPhase>[1],
        { isHistoryMode: false },
        undefined,
        undefined,
        publishHistory,
        ["0", "group-a"],
      ),
    ).rejects.toThrow("Group cash flow months did not match the no-group view");
    expect(publishHistory).not.toHaveBeenCalled();
  });
});
