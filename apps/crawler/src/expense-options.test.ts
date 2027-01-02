import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loginWithAuthState } from "./auth/login.js";
import { acquireCrawlerRunLock, CrawlerAlreadyRunningError } from "./crawler-run-lock.js";
import {
  createExpenseOptionsService,
  loadExpenseOptions,
  readExpenseOptions,
  toSourceName,
  type ExpenseOptions,
} from "./expense-options.js";

const launch = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const switchGroup = vi.hoisted(() => vi.fn<(page: unknown, groupId: string) => Promise<void>>());
const restoreGroup = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock("playwright", () => ({ chromium: { launch } }));
vi.mock("./scrapers/group.js", () => ({
  NO_GROUP_ID: "0",
  switchGroup,
  createGroupScope: async () => ({
    originalGroup: { id: "group-a" },
    [Symbol.asyncDispose]: restoreGroup,
  }),
}));
vi.mock("./transaction-import/money-forward.js", () => ({
  readSpendingSourceOptions: async () => [
    { value: "source-a", label: "Example Pay (1,200円)" },
    { value: "0", label: "なし" },
  ],
}));
vi.mock("./scrapers/category-candidates.js", () => ({
  scrapeCategoryCandidates: async () => [
    { largeCategoryName: "Category A", middleCategoryName: "Subcategory A", isIncome: false },
    { largeCategoryName: "Income", middleCategoryName: "Subcategory B", isIncome: true },
  ],
}));
vi.mock("./auth/login.js", () => ({ loginWithAuthState: vi.fn<() => Promise<void>>() }));
vi.mock("./browser/context.js", () => ({
  createBrowserContext: async (browser: { page: unknown }) => ({
    newPage: async () => browser.page,
  }),
}));
vi.mock("./logger.js", () => ({ debug: vi.fn<() => void>(), error: vi.fn<() => void>() }));
vi.mock("./observability.js", () => ({ captureExceptionOnce: vi.fn<() => void>() }));

const options: ExpenseOptions = {
  sources: ["Example Pay", "なし"],
  categories: [{ category: "Category A", subCategory: "Subcategory A" }],
};
const fetchedAt = "2026-01-01T00:00:00.000Z";
const saved = { ...options, fetchedAt };
const TEN_MINUTES = 10 * 60 * 1000;

let tempDir: string;
let lockPath: string;
let filePath: string;
const acquireLock = () => acquireCrawlerRunLock("expense", { lockPath });

function createService(load = vi.fn<() => Promise<ExpenseOptions>>(async () => options)) {
  return { load, get: createExpenseOptionsService({ load, acquireLock, filePath, waitMs: 500 }) };
}

function setElapsed(ms: number) {
  vi.setSystemTime(Date.parse(fetchedAt) + ms);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setElapsed(0);
  tempDir = await mkdtemp(path.join(os.tmpdir(), "mf-dashboard-expense-"));
  lockPath = path.join(tempDir, "crawler-run.lock");
  filePath = path.join(tempDir, "expense-options.json");
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(tempDir, { recursive: true, force: true });
});

describe("toSourceName", () => {
  test.each([
    ["Example Pay (1,200円)", "Example Pay"],
    ["Example Card (-1,200円)", "Example Card"],
    ["Example Bank（0円）", "Example Bank"],
    ["Example Pay (Sub) (1,200円)", "Example Pay (Sub)"],
    ["Example Pay (Sub)", "Example Pay (Sub)"],
    ["Example (日本円)", "Example (日本円)"],
    ["なし", "なし"],
  ])("strips only the trailing balance of %s", (label, expected) => {
    expect(toSourceName(label)).toBe(expected);
  });
});

function fakePage() {
  const workPage = {
    goto: async () => {},
    locator: () => ({ first: () => ({ waitFor: async () => {} }) }),
    close: vi.fn<() => Promise<void>>(async () => {}),
  };
  const page = {
    goto: vi.fn<(url: string) => Promise<void>>(async () => {}),
    context: () => ({ newPage: async () => workPage }),
  };
  return { page, workPage };
}

describe("readExpenseOptions", () => {
  test("reads every source and the expense categories outside any group", async () => {
    const { page, workPage } = fakePage();

    await expect(readExpenseOptions(page as never)).resolves.toEqual(options);
    expect(switchGroup).toHaveBeenCalledWith(workPage, "0");
    expect(page.goto).toHaveBeenCalledWith("about:blank");
    expect(restoreGroup).toHaveBeenCalled();
  });
});

describe("expense options service", () => {
  test("does not return an expired result when the read fails", async () => {
    await createService().get();
    setElapsed(TEN_MINUTES + 1);
    const { get } = createService(
      vi.fn<() => Promise<ExpenseOptions>>(async () => {
        throw new Error("read failed");
      }),
    );

    await expect(get()).rejects.toThrow("read failed");
  });

  test("joins concurrent requests and saves the result with its time", async () => {
    const { get, load } = createService();

    await expect(Promise.all([get(), get()])).resolves.toEqual([saved, saved]);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(readFile(filePath, "utf8").then(JSON.parse)).resolves.toEqual(saved);
  });

  test("returns the saved result for 10 minutes, even after a restart", async () => {
    await createService().get();
    const { get, load } = createService();

    setElapsed(TEN_MINUTES);
    await expect(get()).resolves.toEqual(saved);
    expect(load).not.toHaveBeenCalled();

    setElapsed(TEN_MINUTES + 1);
    await expect(get()).resolves.toEqual({
      ...options,
      fetchedAt: new Date(Date.parse(fetchedAt) + TEN_MINUTES + 1).toISOString(),
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("returns an expired result while the crawler holds the lock", async () => {
    await createService().get();
    const lock = await acquireCrawlerRunLock("cli", { lockPath });
    const { get, load } = createService();
    setElapsed(TEN_MINUTES + 1);

    await expect(get()).resolves.toEqual(saved);
    expect(load).not.toHaveBeenCalled();
    await lock.release();
  });

  test("rejects while the crawler holds the lock and nothing is saved", async () => {
    const lock = await acquireCrawlerRunLock("cli", { lockPath });
    const { get, load } = createService();

    await expect(get()).rejects.toBeInstanceOf(CrawlerAlreadyRunningError);
    expect(load).not.toHaveBeenCalled();

    await lock.release();
    await expect(get()).resolves.toEqual(saved);
  });

  test.each([
    ["is not JSON", "{"],
    ["is null", "null"],
    ["has an unexpected shape", JSON.stringify({ fetchedAt, sources: [1], categories: [] })],
    ["has no valid time", JSON.stringify({ ...options, fetchedAt: "unknown" })],
  ])("reads again when the saved file %s", async (_name, contents) => {
    await writeFile(filePath, contents);
    const { get, load } = createService();

    await expect(get()).resolves.toEqual(saved);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("answers processing on a slow read and returns its result later", async () => {
    let finish!: (value: ExpenseOptions) => void;
    const { get, load } = createService(
      vi.fn<() => Promise<ExpenseOptions>>(() => new Promise((resolve) => (finish = resolve))),
    );

    await expect(get()).resolves.toBe("processing");
    finish(options);
    await expect(get()).resolves.toEqual(saved);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("reports a late failure once, releases the lock, and reads again", async () => {
    let fail!: (reason: Error) => void;
    const { get } = createService(
      vi
        .fn<() => Promise<ExpenseOptions>>()
        .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
        .mockResolvedValue(options),
    );

    await expect(get()).resolves.toBe("processing");
    fail(new Error("read failed"));
    await expect(get()).rejects.toThrow("read failed");
    await expect(get()).resolves.toEqual(saved);
  });

  test.each([
    ["reports", TEN_MINUTES, 1],
    ["forgets", TEN_MINUTES + 1, 2],
  ])("%s a failure that nobody received after %i ms", async (_name, elapsed, loads) => {
    let fail!: (reason: Error) => void;
    let released!: () => void;
    const failureSettled = new Promise<void>((resolve) => (released = resolve));
    const load = vi
      .fn<() => Promise<ExpenseOptions>>()
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
      .mockResolvedValue(options);
    const get = createExpenseOptionsService({
      load,
      acquireLock: async () => {
        const lock = await acquireLock();
        const release = async () => {
          await lock.release();
          released();
        };
        return { ...lock, release };
      },
      filePath,
      waitMs: 500,
    });
    await expect(get()).resolves.toBe("processing");
    fail(new Error("read failed"));
    await failureSettled;
    // The failure is recorded in the microtasks that follow the release.
    await new Promise((resolve) => setImmediate(resolve));

    setElapsed(elapsed);
    await get().catch(() => {});

    expect(load).toHaveBeenCalledTimes(loads);
  });
});

describe("loadExpenseOptions", () => {
  function launchWith(page: unknown) {
    const close = vi.fn<() => Promise<void>>();
    launch.mockResolvedValue({ close, page });
    return close;
  }

  test.each([
    ["restores the group", async () => {}, "timed out"],
    [
      "gives up on a stuck restore",
      () => new Promise<void>(() => {}),
      "Restoring the group selection",
    ],
  ])("%s before closing the browser at the deadline", async (_name, restore, message) => {
    const { page, workPage } = fakePage();
    const close = launchWith(page);
    vi.mocked(loginWithAuthState).mockResolvedValue();
    switchGroup.mockImplementationOnce(() => new Promise<void>(() => {}));
    restoreGroup.mockReset().mockImplementationOnce(restore);

    await expect(loadExpenseOptions(50, 50)).rejects.toThrow(message);
    expect(workPage.close).toHaveBeenCalledBefore(restoreGroup);
    expect(page.goto).toHaveBeenCalledBefore(restoreGroup);
    expect(restoreGroup).toHaveBeenCalledBefore(close);
  });

  test.each([
    ["the deadline passes", () => new Promise<void>(() => {}), "timed out"],
    ["the login fails", () => Promise.reject(new Error("login failed")), "login failed"],
  ])("closes the browser when %s", async (_name, login, message) => {
    const close = launchWith({});
    vi.mocked(loginWithAuthState).mockImplementation(login);

    await expect(loadExpenseOptions(50)).rejects.toThrow(message);
    expect(close).toHaveBeenCalled();
  });
});
