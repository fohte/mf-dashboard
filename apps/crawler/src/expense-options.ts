import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { mfUrls } from "@mf-dashboard/meta/urls";
import { chromium, type Page } from "playwright";
import { loginWithAuthState } from "./auth/login.js";
import { createBrowserContext } from "./browser/context.js";
import {
  acquireCrawlerRunLock,
  CrawlerAlreadyRunningError,
  EXPENSE_LOCK_SOURCE,
} from "./crawler-run-lock.js";
import { getCrawlerRunStatePath } from "./crawler-run-state.js";
import { error } from "./logger.js";
import { captureExceptionOnce } from "./observability.js";
import { scrapeCategoryCandidates } from "./scrapers/category-candidates.js";
import { createGroupScope, NO_GROUP_ID, switchGroup } from "./scrapers/group.js";
import { readSpendingSourceOptions } from "./transaction-import/money-forward.js";

const DEADLINE_MS = 5 * 60 * 1000;
// Below the MCP server's request timeout, so that it receives "processing" instead of aborting.
const RESPONSE_WAIT_MS = 45 * 1000;
const FRESH_MS = 10 * 60 * 1000;
const FAILURE_KEEP_MS = 10 * 60 * 1000;
const RESTORE_MS = 30 * 1000;

export interface ExpenseOptions {
  sources: string[];
  categories: { category: string; subCategory: string }[];
}

export type SavedExpenseOptions = ExpenseOptions & { fetchedAt: string };

export function getExpenseOptionsPath(): string {
  const statePath = process.env.CRAWLER_STATE_PATH ?? getCrawlerRunStatePath();
  return path.join(path.dirname(statePath), "expense-options.json");
}

// A missing or broken file only means the options have to be read again.
export async function readSavedOptions(filePath: string): Promise<SavedExpenseOptions | null> {
  try {
    const saved = JSON.parse(await readFile(filePath, "utf8")) as SavedExpenseOptions;
    const valid =
      !Number.isNaN(Date.parse(saved.fetchedAt)) &&
      saved.sources.every((source) => typeof source === "string") &&
      saved.categories.every(
        (item) => typeof item.category === "string" && typeof item.subCategory === "string",
      );
    return valid ? saved : null;
  } catch {
    return null;
  }
}

async function saveOptions(filePath: string, options: SavedExpenseOptions): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(options), { mode: 0o600 });
  await rename(temporaryPath, filePath);
}

// The balance changes over time, so it is not part of the name.
export function toSourceName(label: string): string {
  return label.replace(/\s*[(（][^()（）]*\d\s*円[)）]\s*$/, "").trim();
}

/** Whether the saved options are recent enough to stand for the current Money Forward forms. */
export function isFresh(saved: SavedExpenseOptions): boolean {
  return Date.now() - Date.parse(saved.fetchedAt) <= FRESH_MS;
}

/** Why the names cannot be resolved with `options`, or null when they can. */
export function findUnknownOption(
  expense: { source: string; category?: string | null; subCategory?: string | null },
  options: ExpenseOptions,
) {
  if (options.sources.filter((source) => source === expense.source).length !== 1) {
    return { reason: "unknown_source", candidates: { sources: options.sources } };
  }
  const matches = options.categories.filter(
    (item) => item.category === expense.category && item.subCategory === expense.subCategory,
  );
  return expense.category && matches.length !== 1
    ? { reason: "unknown_category", candidates: { categories: options.categories } }
    : null;
}

async function readForms(page: Page): Promise<ExpenseOptions> {
  // The selected group can limit the accounts that the form offers.
  await switchGroup(page, NO_GROUP_ID);

  await page.goto(mfUrls.cashFlow, { waitUntil: "domcontentloaded" });
  await page
    .locator("#user_asset_act_sub_account_id_hash")
    .first()
    .waitFor({ state: "attached", timeout: 30000 });
  const sources = (await readSpendingSourceOptions(page)).map(({ label }) => toSourceName(label));
  const categories = (await scrapeCategoryCandidates(page))
    .filter(({ isIncome }) => !isIncome)
    .map(({ largeCategoryName, middleCategoryName }) => ({
      category: largeCategoryName,
      subCategory: middleCategoryName,
    }));
  return { sources, categories };
}

async function within<T>(ms: number, message: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `run` in a separate tab and then restores the selected group, also when `run` fails. */
export async function withRestoredGroup<T>(
  page: Page,
  run: (workPage: Page) => Promise<T>,
  { deadline = new Promise<never>(() => {}), restoreMs = RESTORE_MS } = {},
): Promise<T> {
  const groupScope = await Promise.race([createGroupScope(page), deadline]);
  if (!groupScope.originalGroup) {
    throw new Error("Could not read the original Money Forward group selection.");
  }
  // A separate tab, so that closing it stops an abandoned run before the group is restored.
  const workPage = await Promise.race([page.context().newPage(), deadline]);
  const restore = async () => {
    await workPage.close();
    // The loaded selector still shows the group from before the switch, which would skip restoring.
    await page.goto("about:blank");
    await groupScope[Symbol.asyncDispose]();
  };
  const restoreInTime = () =>
    within(restoreMs, "Restoring the group selection timed out.", restore());

  let result: T;
  try {
    result = await Promise.race([run(workPage), deadline]);
  } catch (err) {
    await restoreInTime().catch((restoreError: unknown) => {
      error("Failed to restore the group selection:", restoreError);
      captureExceptionOnce(restoreError);
    });
    throw err;
  }
  await restoreInTime();
  return result;
}

export function readExpenseOptions(
  page: Page,
  limits?: { deadline?: Promise<never>; restoreMs?: number },
): Promise<ExpenseOptions> {
  return withRestoredGroup(page, readForms, limits);
}

/** Logs in on a new browser and closes it when `run` ends. `deadline` rejects after `deadlineMs`. */
export async function withLoggedInPage<T>(
  deadlineMs: number,
  timeoutMessage: string,
  run: (page: Page, deadline: Promise<never>) => Promise<T>,
): Promise<T> {
  const browser = await chromium.launch({ headless: true, timeout: 30000 });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), deadlineMs);
  });
  const logIn = async () => {
    const context = await createBrowserContext(browser, { useAuthState: true });
    const page = await context.newPage();
    await loginWithAuthState(page, context);
    return page;
  };
  try {
    const page = await Promise.race([logIn(), deadline]);
    return await run(page, deadline);
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

export function loadExpenseOptions(
  deadlineMs = DEADLINE_MS,
  restoreMs = RESTORE_MS,
): Promise<ExpenseOptions> {
  return withLoggedInPage(deadlineMs, "Reading expense options timed out.", (page, deadline) =>
    readExpenseOptions(page, { deadline, restoreMs }),
  );
}

export function createExpenseOptionsService({
  load = loadExpenseOptions,
  acquireLock = () => acquireCrawlerRunLock(EXPENSE_LOCK_SOURCE),
  filePath = getExpenseOptionsPath(),
  waitMs = RESPONSE_WAIT_MS,
} = {}): () => Promise<SavedExpenseOptions | "processing"> {
  // A failed read stays here for a while so that one request can receive the failure.
  let pending: { result: Promise<SavedExpenseOptions>; failedAt: number } | null = null;

  async function fetchOptions(): Promise<SavedExpenseOptions> {
    const lock = await acquireLock();
    try {
      const options = { ...(await load()), fetchedAt: new Date().toISOString() };
      await saveOptions(filePath, options);
      return options;
    } catch (err) {
      error("Failed to read expense options:", err);
      captureExceptionOnce(err);
      throw err;
    } finally {
      await lock.release();
    }
  }

  return async () => {
    const saved = await readSavedOptions(filePath);
    if (saved && isFresh(saved)) return saved;

    if (!pending || Date.now() - pending.failedAt > FAILURE_KEEP_MS) {
      const attempt = { result: fetchOptions(), failedAt: Number.POSITIVE_INFINITY };
      attempt.result.then(
        () => {
          pending = null;
        },
        () => {
          attempt.failedAt = Date.now();
        },
      );
      pending = attempt;
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"processing">((resolve) => {
      timer = setTimeout(() => resolve("processing"), waitMs);
    });
    try {
      return await Promise.race([pending.result, timeout]);
    } catch (err) {
      pending = null;
      // Old options are better than none while the crawler is running.
      if (saved && err instanceof CrawlerAlreadyRunningError) return saved;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}
