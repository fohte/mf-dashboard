import { closeDb } from "@mf-dashboard/db";
import { runCashFlowBackfillPhase } from "./cash-flow-backfill.js";
import { buildCleanupGroupIds } from "./cleanup-groups.js";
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
  type CrawlerRuntime,
} from "./crawler-phases.js";
import {
  CRAWLER_STEPS,
  normalizeCrawlerError,
  runCrawlerStep,
  type CrawlerProgressReporter,
} from "./crawler-progress.js";
import { runHooks } from "./hooks/runner.js";
import { error, info, warn } from "./logger.js";
import { sendHookFailureNotifications } from "./notification.js";
import { captureExceptionOnce } from "./observability.js";
import { createGroupScope, isNoGroup } from "./scrapers/group.js";
import { notifyWebRefresh } from "./web-refresh.js";

async function disposeGroupScope(
  groupScope: Awaited<ReturnType<typeof createGroupScope>>,
  alreadyFailed: boolean,
): Promise<void> {
  try {
    await groupScope[Symbol.asyncDispose]();
  } catch (restoreError) {
    if (!alreadyFailed) throw restoreError;
    warn("Group restoration also failed after an earlier failure");
  }
}

export async function runCrawler(progress: CrawlerProgressReporter): Promise<void> {
  const config = runLoadPhase();
  let runtime: CrawlerRuntime | null = null;

  try {
    const activeRuntime = await runSetupPhase(config);
    runtime = activeRuntime;
    await runCrawlerStep(
      progress,
      CRAWLER_STEPS.authentication,
      () => runAuthPhase(activeRuntime.page, activeRuntime.context),
      { failureCode: "auth_failed" },
    );

    const hooksStep = await progress.startStep(CRAWLER_STEPS.hooks);
    const hookResult = await runHooks(activeRuntime.page);
    if (hookResult.hookCount === 0) {
      await progress.skipStep(hooksStep);
    } else if (hookResult.failures.length > 0) {
      await progress.warnStep(hooksStep, {
        code: "unknown_error",
        message: "Hook の実行に失敗しました。家計簿の取得・保存は続行します",
      });
      await sendHookFailureNotifications(hookResult.failures);
    } else {
      await progress.completeStep(hooksStep);
    }

    let scrapeResult: Awaited<ReturnType<typeof runScrapePhase>>;
    let originalGroup: Awaited<ReturnType<typeof createGroupScope>>["originalGroup"];
    const groupScope = await createGroupScope(activeRuntime.page);
    let crawlFailed = false;
    let backfillFailed = false;
    try {
      originalGroup = groupScope.originalGroup;
      scrapeResult = await runScrapePhase(activeRuntime.page, config, progress);
      const cleanupResult = config.cleanupGroups
        ? buildCleanupGroupIds(scrapeResult.groupDataList)
        : null;
      if (config.cleanupGroups && !cleanupResult) {
        warn(
          "Skipped group cleanup because no groups were scraped; group selector retrieval may have failed.",
        );
      }
      const institutionCategories = await runCrawlerStep(
        progress,
        CRAWLER_STEPS.institutionCategories,
        () => runInstitutionCategoryPhase(activeRuntime.page),
      );
      const groupIds = scrapeResult.groupDataList
        .filter((groupData) => !isNoGroup(groupData.group.id))
        .map((groupData) => groupData.group.id);
      await runCrawlerStep(progress, CRAWLER_STEPS.databaseSave, () =>
        runCashFlowHistoryPhase(
          activeRuntime.db,
          activeRuntime.page,
          {
            ...config,
            activeAccountingMonth: scrapeResult.globalData.cashFlow.month,
          },
          activeRuntime.categoryDecision,
          progress,
          async (historyMonths, groupCashFlowPeriods) => {
            const savedCounts = await runSavePhase(
              activeRuntime.db,
              activeRuntime.page,
              scrapeResult,
              activeRuntime.categoryDecision,
              historyMonths,
              cleanupResult?.ids,
              institutionCategories,
              groupCashFlowPeriods,
            );
            if (cleanupResult) info("Cleaned up groups not found in MoneyForward");
            return savedCounts;
          },
          groupIds,
        ),
      );
      backfillFailed = !(await runCashFlowBackfillPhase(
        activeRuntime.db,
        activeRuntime.page,
        { activeAccountingMonth: scrapeResult.globalData.cashFlow.month, groupIds },
        activeRuntime.categoryDecision,
        progress,
      ));
      await runCrawlerStep(progress, CRAWLER_STEPS.analytics, () =>
        runAnalyticsPhase(activeRuntime.db, scrapeResult.groupDataList),
      );
    } catch (err) {
      crawlFailed = true;
      throw err;
    } finally {
      // A failed backfill may leave the page unusable, which must not stop the notification.
      await disposeGroupScope(groupScope, crawlFailed || backfillFailed);
    }
    const notificationStep = await progress.startStep(CRAWLER_STEPS.notification);
    const notificationFailure = await runNotificationPhase(
      scrapeResult.groupDataList,
      config.defaultGroupName ? scrapeResult.defaultGroup : originalGroup,
    );
    if (notificationFailure) {
      await progress.warnStep(
        notificationStep,
        normalizeCrawlerError(notificationFailure, "notification_failed"),
      );
    } else {
      await progress.completeStep(notificationStep);
    }

    const webRefreshStep = await progress.startStep(CRAWLER_STEPS.webCacheRefresh);
    try {
      await notifyWebRefresh();
      await progress.completeStep(webRefreshStep);
    } catch (err) {
      await progress.warnStep(
        webRefreshStep,
        normalizeCrawlerError(err, "web_cache_refresh_failed"),
      );
      error("Failed to refresh web cache:", err);
      captureExceptionOnce(err);
    }

    info("Completed!");
  } catch (err) {
    captureExceptionOnce(err);
    await handleCrawlerFailure(err, runtime?.page, config);
    throw err;
  } finally {
    try {
      if (runtime) {
        await runtime.browser.close();
      }
    } finally {
      closeDb();
    }
  }
}
