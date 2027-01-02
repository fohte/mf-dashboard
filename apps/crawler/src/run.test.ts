import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runCashFlowBackfillPhase } from "./cash-flow-backfill.js";
import {
  handleCrawlerFailure,
  runAnalyticsPhase,
  runAuthPhase,
  runCashFlowHistoryPhase,
  runInstitutionCategoryPhase,
  runLoadPhase,
  runNotificationPhase,
  runSavePhase,
  runScrapePhase,
  runSetupPhase,
} from "./crawler-phases.js";
import { CRAWLER_STEPS, createCrawlerProgressReporter } from "./crawler-progress.js";
import { runHooks } from "./hooks/runner.js";
import { sendHookFailureNotifications } from "./notification.js";
import { captureExceptionOnce } from "./observability.js";
import { runCrawler } from "./run.js";
import { createGroupScope } from "./scrapers/group.js";
import { notifyWebRefresh } from "./web-refresh.js";

vi.mock("@mf-dashboard/db", () => ({ closeDb: vi.fn<() => void>() }));
vi.mock("./observability.js", () => ({
  captureExceptionOnce: vi.fn<() => void>(),
  initializeObservability: vi.fn<() => void>(),
}));
vi.mock("./crawler-phases.js", () => ({
  handleCrawlerFailure: vi.fn<() => void>(),
  runAnalyticsPhase: vi.fn<() => void>(),
  runAuthPhase: vi.fn<() => void>(),
  runCashFlowHistoryPhase: vi.fn<() => void>(),
  runInstitutionCategoryPhase: vi.fn<() => Map<string, string>>(),
  runLoadPhase: vi.fn<() => void>(),
  runNotificationPhase: vi.fn<() => void>(),
  runSavePhase: vi.fn<() => void>(),
  runScrapePhase: vi.fn<() => void>(),
  runSetupPhase: vi.fn<() => void>(),
}));
vi.mock("./cash-flow-backfill.js", () => ({
  runCashFlowBackfillPhase: vi.fn<() => void>(),
}));
vi.mock("./scrapers/group.js", () => ({
  createGroupScope: vi.fn<() => void>(),
  isNoGroup: (groupId: string) => groupId === "0",
}));
vi.mock("./web-refresh.js", () => ({ notifyWebRefresh: vi.fn<() => void>() }));
vi.mock("./hooks/runner.js", () => ({ runHooks: vi.fn<() => void>() }));
vi.mock("./notification.js", () => ({ sendHookFailureNotifications: vi.fn<() => void>() }));

let tempDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  tempDir = await mkdtemp(path.join(os.tmpdir(), "crawler-run-progress-"));
  vi.mocked(runLoadPhase).mockReturnValue({
    skipRefresh: false,
    cleanupGroups: false,
    authState: "configured",
    isDebug: false,
    isHeaded: false,
  });
  vi.mocked(runCashFlowBackfillPhase).mockResolvedValue(true);
  vi.mocked(runSetupPhase).mockResolvedValue({
    db: {} as never,
    browser: { close: vi.fn<() => Promise<void>>() } as never,
    context: {} as never,
    page: {} as never,
    categoryDecision: { config: null, usage: { llmCallsUsed: 0 } },
  });
  vi.mocked(createGroupScope).mockResolvedValue({
    originalGroup: null,
    [Symbol.asyncDispose]: vi.fn<() => Promise<void>>(),
  });
  vi.mocked(runNotificationPhase).mockResolvedValue(null);
  vi.mocked(runHooks).mockResolvedValue({ hookCount: 1, failures: [] });
  vi.mocked(sendHookFailureNotifications).mockResolvedValue(undefined);
  vi.mocked(notifyWebRefresh).mockResolvedValue(undefined);
  vi.mocked(runSavePhase).mockResolvedValue([]);
  vi.mocked(runInstitutionCategoryPhase).mockResolvedValue(new Map([["account-a", "銀行"]]));
  vi.mocked(runCashFlowHistoryPhase).mockImplementation(
    async (_db, _page, _config, _categoryDecision, _progress, publishHistory) => {
      if (!publishHistory) throw new Error("publishHistory is required");
      await publishHistory([], []);
    },
  );
  vi.mocked(runScrapePhase).mockImplementation(async (_page, _config, progress) => {
    for (const [step, metadata] of [
      [CRAWLER_STEPS.groupList],
      [CRAWLER_STEPS.refresh],
      [CRAWLER_STEPS.registeredAccounts],
      [CRAWLER_STEPS.portfolio],
      [CRAWLER_STEPS.liabilities],
      [CRAWLER_STEPS.monthlyCashFlow, { month: "2026-07" }],
      [CRAWLER_STEPS.groupData, { groupName: "Group A" }],
    ] as const) {
      const stepId = await progress.startStep(step, metadata);
      await progress.completeStep(stepId);
    }
    return {
      defaultGroup: null,
      globalData: {
        registeredAccounts: { accounts: [] },
        portfolio: { items: [], totalAssets: 0 },
        liabilities: { items: [], totalLiabilities: 0 },
        cashFlow: {
          month: "2026-07",
          totalIncome: 0,
          totalExpense: 0,
          balance: 0,
          items: [],
        },
        refreshResult: { completed: true, incompleteAccounts: [] },
      },
      groupDataList: [{ group: { id: "0" } } as never, { group: { id: "group-a" } } as never],
    };
  });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("runCrawler progress", () => {
  test("認証失敗時はスクレイプを開始しない", async () => {
    const authError = new Error("Login failed");
    vi.mocked(runAuthPhase).mockRejectedValueOnce(authError);
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await expect(runCrawler(progress)).rejects.toBe(authError);

    expect(runScrapePhase).not.toHaveBeenCalled();
    expect(createGroupScope).not.toHaveBeenCalled();
    expect(captureExceptionOnce).toHaveBeenCalledOnce();
    expect(captureExceptionOnce).toHaveBeenCalledWith(authError);
    expect(handleCrawlerFailure).toHaveBeenCalledWith(
      authError,
      expect.anything(),
      expect.anything(),
    );
  });

  test("atomic database save失敗を database save step に記録する", async () => {
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });
    vi.mocked(runSavePhase).mockRejectedValueOnce(new Error("database cleanup failed"));

    await expect(runCrawler(progress)).rejects.toThrow("database cleanup failed");

    expect(progress.getState().timeline).toContainEqual(
      expect.objectContaining({ step: "database_save", status: "failed" }),
    );
  });

  test("通常成功でユーザー向けの全 step を順に記録する", async () => {
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await runCrawler(progress);
    await progress.finish("success");

    expect(captureExceptionOnce).not.toHaveBeenCalled();
    expect(progress.getState().runStatus).toBe("success");
    expect(progress.getState().timeline.map(({ step, status }) => ({ step, status }))).toEqual([
      { step: "authentication", status: "done" },
      { step: "hooks", status: "done" },
      { step: "group_list", status: "done" },
      { step: "moneyforward_refresh", status: "done" },
      { step: "registered_accounts", status: "done" },
      { step: "portfolio", status: "done" },
      { step: "liabilities", status: "done" },
      { step: "cash_flow_history", status: "done" },
      { step: "group_data", status: "done" },
      { step: "institution_categories", status: "done" },
      { step: "database_save", status: "done" },
      { step: "analytics", status: "done" },
      { step: "notification", status: "done" },
      { step: "web_cache_refresh", status: "done" },
    ]);
    expect(runAuthPhase).toHaveBeenCalledOnce();
    expect(runHooks).toHaveBeenCalledOnce();
    expect(runSavePhase).toHaveBeenCalledOnce();
    expect(runInstitutionCategoryPhase).toHaveBeenCalledOnce();
    expect(runCashFlowHistoryPhase).toHaveBeenCalledOnce();
    expect(runCashFlowHistoryPhase).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ activeAccountingMonth: "2026-07" }),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      ["group-a"],
    );
    expect(runAnalyticsPhase).toHaveBeenCalledOnce();
  });

  test("Hook がない場合は skipped として記録して更新を続ける", async () => {
    vi.mocked(runHooks).mockResolvedValueOnce({ hookCount: 0, failures: [] });
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await runCrawler(progress);

    expect(progress.getState().timeline).toContainEqual(
      expect.objectContaining({ step: "hooks", status: "skipped" }),
    );
    expect(runScrapePhase).toHaveBeenCalledOnce();
    expect(runSavePhase).toHaveBeenCalledOnce();
  });

  test("Hook failure を warning に記録して通知後も更新を続ける", async () => {
    const hookFailures = [{ fileName: "sample-hook.ts", errorMessage: "synthetic failure" }];
    vi.mocked(runHooks).mockResolvedValueOnce({ hookCount: 2, failures: hookFailures });
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await runCrawler(progress);

    expect(progress.getState().timeline).toContainEqual(
      expect.objectContaining({ step: "hooks", status: "warning" }),
    );
    expect(sendHookFailureNotifications).toHaveBeenCalledWith(hookFailures);
    expect(runScrapePhase).toHaveBeenCalledOnce();
    expect(runSavePhase).toHaveBeenCalledOnce();
    expect(runNotificationPhase).toHaveBeenCalledOnce();
    expect(notifyWebRefresh).toHaveBeenCalledOnce();
  });

  test("グループ復元を完了してから成功通知を送る", async () => {
    const originalGroup = { id: "group-a", name: "Group A", isCurrent: true };
    const dispose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    vi.mocked(createGroupScope).mockResolvedValueOnce({
      originalGroup,
      [Symbol.asyncDispose]: dispose,
    });
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await runCrawler(progress);

    expect(runNotificationPhase).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ group: expect.objectContaining({ id: "0" }) }),
        expect.objectContaining({ group: expect.objectContaining({ id: "group-a" }) }),
      ]),
      originalGroup,
    );
    expect(dispose).toHaveBeenCalledOnce();
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runNotificationPhase).mock.invocationCallOrder[0]!,
    );
  });

  test("設定したグループへ成功通知し、crawl開始時のグループ復元は維持する", async () => {
    const originalGroup = { id: "group-a", name: "Group A", isCurrent: true };
    const configuredGroup = { id: "group-b", name: "Group B", isCurrent: true };
    const dispose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    vi.mocked(runLoadPhase).mockReturnValue({
      skipRefresh: false,
      cleanupGroups: false,
      defaultGroupName: "Group B",
      authState: "configured",
      isDebug: false,
      isHeaded: false,
    });
    vi.mocked(createGroupScope).mockResolvedValueOnce({
      originalGroup,
      [Symbol.asyncDispose]: dispose,
    });
    vi.mocked(runScrapePhase).mockResolvedValueOnce({
      defaultGroup: configuredGroup,
      groupDataList: [],
      globalData: {
        registeredAccounts: { accounts: [] },
        portfolio: { items: [], totalAssets: 0 },
        liabilities: { items: [], totalLiabilities: 0 },
        cashFlow: { month: "2026-07", totalIncome: 0, totalExpense: 0, balance: 0, items: [] },
        refreshResult: null,
      },
    });
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await runCrawler(progress);

    expect(runNotificationPhase).toHaveBeenCalledWith([], configuredGroup);
    expect(dispose).toHaveBeenCalledOnce();
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runNotificationPhase).mock.invocationCallOrder[0]!,
    );
  });

  test("グループ復元に失敗した場合は成功通知とweb refreshを実行しない", async () => {
    const restoreError = new Error("Group switch timed out");
    vi.mocked(createGroupScope).mockResolvedValueOnce({
      originalGroup: null,
      [Symbol.asyncDispose]: vi.fn<() => Promise<void>>().mockRejectedValue(restoreError),
    });
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await expect(runCrawler(progress)).rejects.toThrow("Group switch timed out");

    expect(runNotificationPhase).not.toHaveBeenCalled();
    expect(notifyWebRefresh).not.toHaveBeenCalled();
    expect(handleCrawlerFailure).toHaveBeenCalledWith(
      restoreError,
      expect.anything(),
      expect.anything(),
    );
  });

  test("crawlとグループ復元が両方失敗した場合は元のcrawl errorを保持する", async () => {
    const crawlError = new Error("portfolio scrape failed");
    const restoreError = new Error("Group switch timed out");
    vi.mocked(runScrapePhase).mockRejectedValueOnce(crawlError);
    vi.mocked(createGroupScope).mockResolvedValueOnce({
      originalGroup: null,
      [Symbol.asyncDispose]: vi.fn<() => Promise<void>>().mockRejectedValue(restoreError),
    });
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await expect(runCrawler(progress)).rejects.toBe(crawlError);
    expect(handleCrawlerFailure).toHaveBeenCalledWith(
      crawlError,
      expect.anything(),
      expect.anything(),
    );
  });

  test("補完は分析より前に実行し、失敗してグループ復元もできなくても通知まで進む", async () => {
    vi.mocked(runCashFlowBackfillPhase).mockResolvedValueOnce(false);
    vi.mocked(createGroupScope).mockResolvedValueOnce({
      originalGroup: null,
      [Symbol.asyncDispose]: vi.fn<() => Promise<void>>().mockRejectedValue(new Error("crashed")),
    });
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await runCrawler(progress);

    expect(runCashFlowBackfillPhase).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { activeAccountingMonth: "2026-07", groupIds: ["group-a"] },
      expect.anything(),
      progress,
    );
    expect(vi.mocked(runCashFlowBackfillPhase).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runAnalyticsPhase).mock.invocationCallOrder[0]!,
    );
    expect(runNotificationPhase).toHaveBeenCalledOnce();
    expect(notifyWebRefresh).toHaveBeenCalledOnce();
  });

  test("history replacementsをcurrent dataと同じsave phaseへ渡す", async () => {
    const historyMonths = [{ items: [], month: "2026-06" }];
    vi.mocked(runCashFlowHistoryPhase).mockImplementation(
      async (_db, _page, _config, _categoryDecision, _progress, publishHistory) => {
        if (!publishHistory) throw new Error("publishHistory is required");
        await publishHistory(historyMonths, []);
      },
    );
    const progress = await createCrawlerProgressReporter(path.join(tempDir, "state.json"), {
      id: "run-a",
      source: "test",
      startedAt: "2026-07-01T00:00:00.000Z",
    });

    await runCrawler(progress);

    expect(runSavePhase).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      historyMonths,
      undefined,
      new Map([["account-a", "銀行"]]),
      [],
    );
  });
});
