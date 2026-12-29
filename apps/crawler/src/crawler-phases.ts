import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { analyzeFinancialData } from "@mf-dashboard/analytics";
import { initDb, type Db } from "@mf-dashboard/db";
import { hasGroupCashFlowPeriod } from "@mf-dashboard/db/repository/group-cash-flow";
import { saveScrapedDataBatch } from "@mf-dashboard/db/repository/save-scraped-data";
import {
  hasCashFlowPeriod,
  type TransactionPeriodReplacement,
} from "@mf-dashboard/db/repository/transactions";
import type { CashFlowSummary, GroupCashFlowPeriodReplacement } from "@mf-dashboard/db/types";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { loginWithAuthState } from "./auth/login.js";
import { hasAuthState } from "./auth/state.js";
import { createBrowserContext } from "./browser/context.js";
import { categorizeCashFlowMonth } from "./category-decision/categorize-cash-flow.js";
import { loadCategoryDecisionConfig } from "./category-decision/config.js";
import type {
  CategoryDecisionUsage,
  NormalizedCategoryDecisionConfig,
} from "./category-decision/types.js";
import {
  CRAWLER_STEPS,
  normalizeCrawlerError,
  type CrawlerProgressReporter,
} from "./crawler-progress.js";
import { buildScrapedData, buildGroupOnlyScrapedData } from "./data-builder.js";
import {
  getHistoryMaxMonthsFromAnchor,
  getHistoryMonth,
  getHistoryMonthFromAnchor,
} from "./history-months.js";
import { runHooks } from "./hooks/runner.js";
import { debug, error, info, log, phase, warn } from "./logger.js";
import { sendFailureNotifications, sendSuccessNotifications } from "./notification.js";
import { scrapeAllGroups, type GroupData, type ScrapeResult } from "./scraper.js";
import { scrapeCashFlowHistory } from "./scrapers/cash-flow-history.js";
import { isNoGroup, switchGroup, NO_GROUP_ID } from "./scrapers/group.js";
import { scrapeInstitutionCategories } from "./scrapers/institution-categories.js";

const DEFAULT_ENV_PATH = path.resolve(import.meta.dirname, "../../../.env");
const DEFAULT_DB_PATH = path.join(import.meta.dirname, "../../../data/moneyforward.db");
const DEBUG_DIR = path.resolve(import.meta.dirname, "../debug");

export interface CrawlerConfig {
  skipRefresh: boolean;
  cleanupGroups: boolean;
  defaultGroupName?: string;
  authState: "configured" | "none";
  dbPath: string;
  dbExists: boolean;
  scrapeMode: string;
  isHistoryMode: boolean;
  isDebug: boolean;
  isHeaded: boolean;
}

export interface CrawlerRuntime {
  db: Db;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  categoryDecision: CategoryDecisionRuntime;
}

export interface CategoryDecisionRuntime {
  config: NormalizedCategoryDecisionConfig | null;
  usage: CategoryDecisionUsage;
}

export function runLoadPhase(): CrawlerConfig {
  phase("Load");
  loadEnvFile();

  const config = loadCrawlerConfig();
  logCrawlerOptions(config);
  return config;
}

function loadEnvFile(envPath = DEFAULT_ENV_PATH): void {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // .env file not found (e.g., CI environment)
  }
}

export function loadCrawlerConfig(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (filePath: string) => boolean = existsSync,
  authStateExists: () => boolean = hasAuthState,
): CrawlerConfig {
  const skipRefresh = env.SKIP_REFRESH === "true";
  const cleanupGroups = env.CLEANUP_GROUPS === "true";
  const dbPath = env.DB_PATH || DEFAULT_DB_PATH;
  const dbExists = fileExists(dbPath);
  const scrapeMode = env.SCRAPE_MODE || (dbExists ? "month" : "history");

  return {
    skipRefresh,
    cleanupGroups,
    defaultGroupName: env.DEFAULT_GROUP_NAME || undefined,
    authState: authStateExists() ? "configured" : "none",
    dbPath,
    dbExists,
    scrapeMode,
    isHistoryMode: scrapeMode === "history",
    isDebug: env.DEBUG === "true",
    isHeaded: env.HEADED === "true",
  };
}

function logCrawlerOptions(config: CrawlerConfig): void {
  phase("Options");
  log(`SKIP_REFRESH:   ${config.skipRefresh}`);
  info(`CLEANUP_GROUPS: ${config.cleanupGroups}`);
  log(`DEFAULT_GROUP_NAME: ${config.defaultGroupName ? "configured" : "not configured"}`);
  log(`SCRAPE_MODE:    ${config.scrapeMode} (DB exists: ${config.dbExists})`);
  log(`DEBUG:          ${config.isDebug}`);
  log(`HEADED:         ${config.isHeaded}`);
  log(`AUTH_STATE:     ${config.authState}`);
}

export async function runSetupPhase(config: CrawlerConfig): Promise<CrawlerRuntime> {
  phase("Setup");
  info("Initializing database");
  const db = await initDb();
  const categoryDecision = await loadCategoryDecisionRuntime();

  let browser: Browser | null = null;
  try {
    log("Launching browser");
    browser = await chromium.launch({
      headless: !config.isHeaded,
    });

    const context = await createBrowserContext(browser, { useAuthState: true });
    const page = await context.newPage();

    return {
      db,
      browser,
      context,
      page,
      categoryDecision,
    };
  } catch (err) {
    if (browser) {
      await browser.close();
    }
    throw err;
  }
}

async function loadCategoryDecisionRuntime(): Promise<CategoryDecisionRuntime> {
  const result = await loadCategoryDecisionConfig(undefined, warn);
  if (result.enabled) {
    info("Category decision: enabled (data/category-rules.json found)");
  } else {
    info("Category decision: disabled (data/category-rules.json not found or invalid)");
  }

  return {
    config: result.config,
    usage: { llmCallsUsed: 0 },
  };
}

export async function runAuthPhase(page: Page, context: BrowserContext): Promise<void> {
  phase("Auth");
  info("Authenticating");
  await loginWithAuthState(page, context);

  info("Running hooks");
  await runHooks(page);
}

export async function runScrapePhase(
  page: Page,
  config: Pick<CrawlerConfig, "defaultGroupName" | "skipRefresh">,
  progress: CrawlerProgressReporter,
): Promise<ScrapeResult> {
  phase("Scrape");
  const scrapeResult = await scrapeAllGroups(page, progress, {
    skipRefresh: config.skipRefresh,
    defaultGroupName: config.defaultGroupName,
  });

  info(`Scraped ${scrapeResult.groupDataList.length} groups`);
  for (const [groupIndex, groupData] of scrapeResult.groupDataList.entries()) {
    log(`  - Group ${groupIndex + 1}${isNoGroup(groupData.group.id) ? " (no group)" : ""}`);
  }

  return scrapeResult;
}

export async function runSavePhase(
  db: Db,
  page: Page,
  scrapeResult: ScrapeResult,
  categoryDecision: CategoryDecisionRuntime = { config: null, usage: { llmCallsUsed: 0 } },
  historyMonths: TransactionPeriodReplacement[] = [],
  cleanupGroupIds?: string[],
  institutionCategories?: ReadonlyMap<string, string>,
  groupCashFlowPeriods: GroupCashFlowPeriodReplacement[] = [],
): Promise<number[]> {
  phase("Save");
  const noGroupData = scrapeResult.groupDataList.find((groupData) => isNoGroup(groupData.group.id));
  let fullData: ReturnType<typeof buildScrapedData> | undefined;

  if (noGroupData) {
    info("Saving full data for no-group view");
    let globalData = scrapeResult.globalData;
    if (categoryDecision.config && historyMonths.length === 0) {
      await switchGroup(page, NO_GROUP_ID);
      globalData = {
        ...globalData,
        cashFlow: await categorizeCashFlowMonth({
          page,
          db,
          cashFlow: globalData.cashFlow,
          config: categoryDecision.config,
          usage: categoryDecision.usage,
        }),
      };
    }

    fullData = buildScrapedData(globalData, noGroupData);
    debug("Full scraped data prepared");
  } else {
    warn("No no-group data found; skipped full data save");
  }

  const groupOnlyData = scrapeResult.groupDataList.filter(
    (groupData) => !isNoGroup(groupData.group.id),
  );

  const groupOnlyScrapedData = groupOnlyData.map((groupData, groupIndex) => {
    info(`Saving group-only data for group ${groupIndex + 1}`);
    return buildGroupOnlyScrapedData(groupData);
  });

  return saveScrapedDataBatch(db, {
    cleanupGroupIds,
    fullData,
    groupOnlyData: groupOnlyScrapedData,
    historyMonths,
    groupCashFlowPeriods,
    institutionCategories,
  });
}

export async function runInstitutionCategoryPhase(page: Page): Promise<Map<string, string>> {
  phase("Institution Categories");
  await switchGroup(page, NO_GROUP_ID);
  log("Scraping institution categories");
  const categoryMap = await scrapeInstitutionCategories(page);
  info(`Scraped ${categoryMap.size} account categories`);
  return categoryMap;
}

export async function runCashFlowHistoryPhase(
  db: Db,
  page: Page,
  config: Pick<CrawlerConfig, "isHistoryMode"> & { activeAccountingMonth?: string },
  categoryDecision: CategoryDecisionRuntime = { config: null, usage: { llmCallsUsed: 0 } },
  progress?: CrawlerProgressReporter,
  publishHistory: (
    months: TransactionPeriodReplacement[],
    groupCashFlowPeriods: GroupCashFlowPeriodReplacement[],
  ) => Promise<number[]> = async (months, groupCashFlowPeriods) =>
    saveScrapedDataBatch(db, {
      groupOnlyData: [],
      historyMonths: months,
      groupCashFlowPeriods,
    }),
  groupIds: string[] = [],
): Promise<void> {
  phase("Cash Flow History");

  const targetGroupIds = [...new Set(groupIds.filter((groupId) => !isNoGroup(groupId)))];

  const now = new Date();
  const activeAccountingMonth = config.activeAccountingMonth ?? getHistoryMonth(now, 0);
  const maxMonths = getHistoryMaxMonthsFromAnchor(activeAccountingMonth);

  // Always refresh the current and previous periods so transactions posted late by an
  // institution are incorporated. History mode extends that window to the oldest gap.
  let monthsToFetch = Math.min(2, maxMonths);
  if (config.isHistoryMode) {
    for (let i = 2; i < maxMonths; i++) {
      const month = getHistoryMonthFromAnchor(activeAccountingMonth, i);
      const missingGroupPeriod = await Promise.all(
        targetGroupIds.map((groupId) =>
          hasGroupCashFlowPeriod(db, groupId, month).then((found) => !found),
        ),
      ).then((missingPeriods) => missingPeriods.some(Boolean));
      if (!(await hasCashFlowPeriod(db, month)) || missingGroupPeriod) {
        monthsToFetch = i + 1;
      }
    }
  }

  info(`Fetching ${monthsToFetch} months`);

  const monthSteps = new Map<string, string>();
  const setupMonth = activeAccountingMonth;
  let setupStepId: string | null = null;
  if (progress) {
    setupStepId = await progress.startStep(CRAWLER_STEPS.monthlyCashFlow, { month: setupMonth });
    monthSteps.set(setupMonth, setupStepId);
  }
  async function failRunningMonthSteps(failure: unknown): Promise<void> {
    if (!progress) return;

    const runningStepIds = new Set(
      progress
        .getState()
        .timeline.filter(({ status }) => status === "running")
        .map(({ id }) => id),
    );
    for (const stepId of monthSteps.values()) {
      if (runningStepIds.has(stepId)) {
        await progress.failStep(stepId, normalizeCrawlerError(failure, "monthly_cash_flow_failed"));
      }
    }
  }

  try {
    await switchGroup(page, NO_GROUP_ID);
    const historyResults = await scrapeCashFlowHistory(page, monthsToFetch, {
      onMonthStart: async (month) => {
        if (!progress) return;
        if (monthSteps.has(month)) {
          setupStepId = null;
          return;
        }
        if (setupStepId) {
          monthSteps.delete(setupMonth);
          monthSteps.set(month, setupStepId);
          await progress.updateStep(setupStepId, { month });
          setupStepId = null;
          return;
        }
        monthSteps.set(month, await progress.startStep(CRAWLER_STEPS.monthlyCashFlow, { month }));
      },
      onMonthFailure: async (month, failure) => {
        const stepId = monthSteps.get(month);
        if (progress && stepId) {
          await progress.failStep(
            stepId,
            normalizeCrawlerError(failure, "monthly_cash_flow_failed"),
          );
        }
      },
    });

    const preparedMonths: Array<TransactionPeriodReplacement & { stepId?: string }> = [];
    for (const { month, progressMonth = month, data: monthData } of historyResults) {
      let stepId = monthSteps.get(progressMonth);
      if (progress && !stepId) {
        stepId = await progress.startStep(CRAWLER_STEPS.monthlyCashFlow, {
          month: progressMonth,
        });
      }
      const categorizedMonthData = await categorizeCashFlowIfConfigured(
        page,
        db,
        monthData,
        categoryDecision,
      );
      preparedMonths.push({
        dateRange:
          categorizedMonthData.periodStart && categorizedMonthData.periodEnd
            ? { from: categorizedMonthData.periodStart, to: categorizedMonthData.periodEnd }
            : undefined,
        isComplete: categorizedMonthData.isComplete,
        items: categorizedMonthData.items,
        month,
        stepId,
      });
    }

    const groupCashFlowPeriods = await scrapeGroupCashFlowPeriods({
      page,
      db,
      groupIds: targetGroupIds,
      monthsToFetch,
      historyResults,
      preparedMonths,
      categoryDecision,
    });

    const savedCounts = await publishHistory(
      preparedMonths.map(({ dateRange, isComplete, items, month }) => ({
        dateRange,
        isComplete,
        items,
        month,
      })),
      groupCashFlowPeriods,
    );
    for (const [index, { month, stepId }] of preparedMonths.entries()) {
      log(`  ${month}: saved ${savedCounts[index] ?? 0} transactions`);
      if (progress && stepId) await progress.completeStep(stepId);
    }
  } catch (failure) {
    await failRunningMonthSteps(failure);
    throw failure;
  }
}

async function categorizeCashFlowIfConfigured(
  page: Page,
  db: Db,
  cashFlow: CashFlowSummary,
  categoryDecision: CategoryDecisionRuntime,
): Promise<CashFlowSummary> {
  if (!categoryDecision.config) return cashFlow;
  return categorizeCashFlowMonth({
    page,
    db,
    cashFlow,
    config: categoryDecision.config,
    usage: categoryDecision.usage,
  });
}

function hasSameCashFlowClassification(
  left: CashFlowSummary["items"][number],
  right: CashFlowSummary["items"][number],
): boolean {
  return (
    left.type === right.type &&
    left.category === right.category &&
    left.subCategory === right.subCategory &&
    left.isTransfer === right.isTransfer &&
    left.isExcludedFromCalculation === right.isExcludedFromCalculation
  );
}

async function scrapeGroupCashFlowPeriods(options: {
  page: Page;
  db: Db;
  groupIds: string[];
  monthsToFetch: number;
  historyResults: Array<{ month: string; data: CashFlowSummary }>;
  preparedMonths: Array<TransactionPeriodReplacement & { stepId?: string }>;
  categoryDecision: CategoryDecisionRuntime;
}): Promise<GroupCashFlowPeriodReplacement[]> {
  const { page, db, groupIds, monthsToFetch, historyResults, preparedMonths, categoryDecision } =
    options;
  const expectedMonths = historyResults.map(({ month }) => month);
  const noGroupItemsByMonth = new Map(
    preparedMonths.map(({ month, items }) => [
      month,
      new Map(items.map((item) => [item.mfId, item])),
    ]),
  );
  const groupCashFlowPeriods: GroupCashFlowPeriodReplacement[] = [];
  let skippedGroupItems = 0;

  for (const [groupIndex, groupId] of groupIds.entries()) {
    info(`Fetching group cash flow ${groupIndex + 1}/${groupIds.length}`);
    await switchGroup(page, groupId);
    const groupHistoryResults = await scrapeCashFlowHistory(page, monthsToFetch);
    const actualMonths = groupHistoryResults.map(({ month }) => month);
    if (
      actualMonths.length !== expectedMonths.length ||
      actualMonths.some((month, index) => month !== expectedMonths[index])
    ) {
      throw new Error(
        `Group cash flow months did not match the no-group view (group ${groupIndex + 1}/${groupIds.length}; expected ${expectedMonths.join(",")}; received ${actualMonths.join(",")})`,
      );
    }

    for (const [index, { month, data: groupCashFlow }] of groupHistoryResults.entries()) {
      const noGroupMonth = historyResults[index]?.data;
      if (!noGroupMonth) throw new Error("No-group cash flow month was not available");

      const noGroupMfIds = new Set(noGroupMonth.items.map(({ mfId }) => mfId));
      const matchedItems = groupCashFlow.items.filter((item) => {
        if (noGroupMfIds.has(item.mfId)) return true;
        skippedGroupItems += 1;
        return false;
      });
      const noGroupItemsByMfId = noGroupItemsByMonth.get(month);
      const itemsToCategorize = matchedItems.filter((item) => {
        const noGroupItem = noGroupItemsByMfId?.get(item.mfId);
        return !noGroupItem || !hasSameCashFlowClassification(item, noGroupItem);
      });
      const categorizedItems =
        itemsToCategorize.length > 0
          ? await categorizeCashFlowIfConfigured(
              page,
              db,
              { ...groupCashFlow, items: itemsToCategorize },
              categoryDecision,
            )
          : { ...groupCashFlow, items: [] };
      const categorizedItemsByMfId = new Map(
        categorizedItems.items.map((item) => [item.mfId, item]),
      );
      const periodStart = groupCashFlow.periodStart ?? noGroupMonth.periodStart;
      const periodEnd = groupCashFlow.periodEnd ?? noGroupMonth.periodEnd;
      if (!periodStart || !periodEnd) {
        throw new Error("Group cash flow period range was not available");
      }

      groupCashFlowPeriods.push({
        groupId,
        month,
        periodStart,
        periodEnd,
        isComplete: groupCashFlow.isComplete === true,
        items: matchedItems.map((item) => {
          const categorizedItem = categorizedItemsByMfId.get(item.mfId) ?? item;
          return {
            mfId: categorizedItem.mfId,
            type: categorizedItem.type,
            category: categorizedItem.category,
            subCategory: categorizedItem.subCategory,
            isTransfer: categorizedItem.isTransfer,
            isExcludedFromCalculation: categorizedItem.isExcludedFromCalculation,
          };
        }),
      });
    }
  }

  if (skippedGroupItems > 0) {
    warn(`Skipped ${skippedGroupItems} group cash flow items absent from the no-group view`);
  }
  return groupCashFlowPeriods;
}

export async function runAnalyticsPhase(db: Db, groupDataList: GroupData[]): Promise<void> {
  phase("Analytics");

  if (groupDataList.length === 0) {
    warn("No group available for analytics");
    return;
  }

  const results = await Promise.all(
    groupDataList.map(async (groupData, groupIndex) => {
      const groupLabel = `group ${groupIndex + 1}`;
      info(`Running financial analysis for ${groupLabel}`);
      const report = await analyzeFinancialData(db, groupData.group.id);
      if (report) {
        info(`Analysis completed and saved for ${groupLabel}`);
      } else {
        log(`No changes detected, skipped analysis for ${groupLabel}`);
      }
      return report;
    }),
  );
  info(`Analytics finished: ${results.filter(Boolean).length}/${groupDataList.length} groups`);
}

export async function runNotificationPhase(
  groupDataList: GroupData[],
  defaultGroup: ScrapeResult["defaultGroup"],
): Promise<Error | null> {
  phase("Notification");

  try {
    await sendSuccessNotifications(groupDataList, defaultGroup);
    return null;
  } catch (err) {
    error("Failed to send notification:", err);
    return err instanceof Error ? err : new Error(String(err));
  }
}

export async function handleCrawlerFailure(
  err: unknown,
  page: Page | undefined,
  config: Pick<CrawlerConfig, "isDebug">,
): Promise<void> {
  error("Error occurred:", err);

  if (config.isDebug && page) {
    try {
      const screenshotPath = await saveDebugScreenshot(page);
      info(`Debug screenshot saved to ${screenshotPath}`);
    } catch (screenshotError) {
      error("Failed to save debug screenshot:", screenshotError);
    }
  }

  const errorForNotification = err instanceof Error ? err : new Error(String(err));
  try {
    await sendFailureNotifications(errorForNotification);
  } catch (notificationError) {
    error("Failed to send error notification:", notificationError);
  }
}

async function saveDebugScreenshot(page: Page, timestamp = Date.now()): Promise<string> {
  const screenshotPath = getDebugScreenshotPath(timestamp);
  await mkdir(path.dirname(screenshotPath), { recursive: true });
  await page.screenshot({ path: screenshotPath, fullPage: true });
  return screenshotPath;
}

export function getDebugScreenshotPath(timestamp = Date.now(), debugDir = DEBUG_DIR): string {
  return path.join(debugDir, `error-${timestamp}.png`);
}
