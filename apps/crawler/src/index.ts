import { CrawlerAlreadyRunningError, runWithCrawlerRunLock } from "./crawler-run-lock.js";
import { error, warn } from "./logger.js";
import { captureExceptionOnce, initializeObservability } from "./observability.js";
import { runCrawler } from "./run.js";

const observability = initializeObservability();

async function main() {
  try {
    await runWithCrawlerRunLock(process.env.CRAWLER_RUN_SOURCE ?? "cli", runCrawler, {
      expenseWaitMs: 10 * 60 * 1000,
    });
  } catch (err) {
    if (err instanceof CrawlerAlreadyRunningError) {
      warn("Crawler is already running; skipped this run");
      return;
    }

    error("Crawler failed:", err);
    captureExceptionOnce(err);
    process.exitCode = 1;
  }
}

void main().finally(async () => {
  await observability?.shutdown();
});
