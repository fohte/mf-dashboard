import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { warn } from "../logger.js";
import {
  clickRefreshButton,
  getMaxWaitMinutes,
  getRefreshStatus,
  navigateToAccountsPage,
  summarizeRefreshRows,
  type RefreshStatusRow,
} from "./refresh.js";

vi.mock("../logger.js", () => ({
  debug: vi.fn<() => void>(),
  info: vi.fn<() => void>(),
  warn: vi.fn<() => void>(),
}));

describe("clickRefreshButton", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(warn).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Returns a page whose updating institutions depend on the seconds elapsed since the wait began.
  function createPage(updatingAt: (elapsedSeconds: number) => string[]): Page {
    // The scraper waits 3 seconds after the click before it starts measuring.
    const waitStartTime = Date.now() + 3000;
    let names: string[] = [];
    const row = (index: number) => ({
      locator: (selector: string) =>
        selector === "td.account-status"
          ? { allTextContents: async () => ["更新中"] }
          : { first: () => ({ count: async () => 1, textContent: async () => names[index] }) },
    });
    const rows = {
      count: async () => {
        names = updatingAt((Date.now() - waitStartTime) / 1000);
        return names.length;
      },
      nth: row,
    };

    return {
      goto: async () => null,
      isClosed: () => false,
      locator: (selector: string) =>
        selector.startsWith("#account-table") ? rows : { first: () => ({ click: async () => {} }) },
      waitForTimeout: async (ms: number) => {
        vi.advanceTimersByTime(ms);
      },
    } as unknown as Page;
  }

  async function run(updatingAt: (elapsedSeconds: number) => string[], maxWaitMinutes = 20) {
    let elapsedSeconds = 0;
    const result = await clickRefreshButton(createPage(updatingAt), {
      maxWaitMinutes,
      onWaiting: (progress) => {
        elapsedSeconds = progress.elapsedSeconds;
      },
    });
    return { elapsedSeconds, result };
  }

  test("更新中がなければすぐに完了する", async () => {
    await expect(run(() => [])).resolves.toEqual({
      elapsedSeconds: 0,
      result: { completed: true, incompleteAccounts: [] },
    });
  });

  test("3分間変化がなければ打ち切る", async () => {
    await expect(run(() => ["Institution A"])).resolves.toEqual({
      elapsedSeconds: 180,
      result: { completed: false, incompleteAccounts: ["Institution A"], remainingCount: 1 },
    });
    expect(warn).toHaveBeenCalledWith("No progress for 3 minutes. 1 accounts still updating:");
  });

  test.each([
    { name: "件数が減る", after: ["Institution A"] },
    { name: "件数が同じで名前が変わる", after: ["Institution A", "Institution C"] },
  ])("$nameと3分を数え直す", async ({ after }) => {
    const { elapsedSeconds, result } = await run((elapsed) =>
      elapsed < 150 ? ["Institution A", "Institution B"] : after,
    );

    expect(elapsedSeconds).toBe(330);
    expect(result.incompleteAccounts).toEqual(after);
  });

  test("減り続ける間は上限まで待つ", async () => {
    const accounts = ["Institution A", "Institution B", "Institution C", "Institution D"];

    await expect(run((elapsed) => accounts.slice(Math.floor(elapsed / 150)), 8)).resolves.toEqual({
      elapsedSeconds: 450,
      result: { completed: false, incompleteAccounts: ["Institution D"], remainingCount: 1 },
    });
    expect(warn).toHaveBeenCalledWith("Max wait time exceeded. 1 accounts still updating:");
  });
});

describe("getMaxWaitMinutes", () => {
  test.each([undefined, "", "0", "-1", "Infinity", "NaN"])(
    "invalid MAX_WAIT_MINUTES=%s は default 値を返す",
    (value) => {
      expect(getMaxWaitMinutes({ MAX_WAIT_MINUTES: value })).toBe(20);
    },
  );

  test("有限の正数を返す", () => {
    expect(getMaxWaitMinutes({ MAX_WAIT_MINUTES: "12.5" })).toBe(12.5);
  });
});

describe("summarizeRefreshRows", () => {
  test.each<{
    expected: { incompleteAccounts: string[]; remainingCount: number };
    name: string;
    rows: RefreshStatusRow[];
  }>([
    {
      name: "更新中のアカウント名と件数を返す",
      rows: [
        { name: "Institution A", statuses: ["更新中"] },
        { name: "Institution B", statuses: ["正常"] },
        { name: "Institution C", statuses: ["更新中"] },
      ],
      expected: {
        incompleteAccounts: ["Institution A", "Institution C"],
        remainingCount: 2,
      },
    },
    {
      name: "複数の状態セルに更新中があれば1件として数える",
      rows: [{ name: "Institution A", statuses: ["更新中", "正常"] }],
      expected: { incompleteAccounts: ["Institution A"], remainingCount: 1 },
    },
    {
      name: "完全一致しない状態は更新中として数えない",
      rows: [
        { name: "Institution A", statuses: ["更新中 → 一時停止中"] },
        { name: "Institution B", statuses: ["再更新中"] },
      ],
      expected: { incompleteAccounts: [], remainingCount: 0 },
    },
    {
      name: "空の行一覧は0件を返す",
      rows: [],
      expected: { incompleteAccounts: [], remainingCount: 0 },
    },
    {
      name: "名称がない更新中行も件数には含める",
      rows: [{ name: null, statuses: [" 更新中 "] }],
      expected: { incompleteAccounts: [], remainingCount: 1 },
    },
    {
      name: "空白のみの名称は除外し更新中行を件数には含める",
      rows: [{ name: " \t ", statuses: ["更新中"] }],
      expected: { incompleteAccounts: [], remainingCount: 1 },
    },
  ])("$name", ({ rows, expected }) => {
    expect(summarizeRefreshRows(rows)).toEqual(expected);
  });
});

describe("getRefreshStatus", () => {
  test("service linkがない更新中行は先頭セルの名称を使う", async () => {
    const statusCells = {
      allTextContents: vi.fn<() => Promise<string[]>>().mockResolvedValue(["更新中"]),
    };
    const nameLink = {
      count: vi.fn<() => Promise<number>>().mockResolvedValue(0),
    };
    const firstCell = {
      textContent: vi.fn<() => Promise<string | null>>().mockResolvedValue(" Institution A "),
    };
    const allCells = {
      first: vi.fn<() => typeof firstCell>().mockReturnValue(firstCell),
    };
    const nameLinkLocator = {
      first: vi.fn<() => typeof nameLink>().mockReturnValue(nameLink),
    };
    const row = {
      locator: vi.fn<
        (selector: string) => typeof statusCells | typeof nameLinkLocator | typeof allCells
      >((selector) => {
        if (selector === "td.account-status") return statusCells;
        if (selector === "td.service a") return nameLinkLocator;
        return allCells;
      }),
    };
    const rows = {
      count: vi.fn<() => Promise<number>>().mockResolvedValue(1),
      nth: vi.fn<() => typeof row>().mockReturnValue(row),
    };
    const page = {
      locator: vi.fn<() => typeof rows>().mockReturnValue(rows),
    } as unknown as Page;

    await expect(getRefreshStatus(page)).resolves.toEqual({
      incompleteAccounts: ["Institution A"],
      remainingCount: 1,
    });
    expect(firstCell.textContent).toHaveBeenCalledOnce();
  });
});

describe("navigateToAccountsPage", () => {
  test.each([
    "page.goto: net::ERR_ABORTED at https://moneyforward.com/accounts",
    "page.goto: Timeout 30000ms exceeded.",
  ])("一時的な遷移エラーを1回だけ再試行する: %s", async (message) => {
    const goto = vi
      .fn<(...args: any[]) => any>()
      .mockRejectedValueOnce(new Error(message))
      .mockResolvedValueOnce(null);
    const isClosed = vi.fn<(...args: any[]) => any>().mockReturnValue(false);
    const retryPage = { goto, isClosed } as unknown as Page;

    await navigateToAccountsPage(retryPage, { retryDelayMs: 0 });

    expect(goto).toHaveBeenCalledTimes(2);
    expect(goto).toHaveBeenCalledWith(
      "https://moneyforward.com/accounts",
      expect.objectContaining({ timeout: 60000, waitUntil: "domcontentloaded" }),
    );
  });

  test("Page crashedは再試行せず元のエラーを返す", async () => {
    const error = new Error("page.goto: Page crashed");
    const goto = vi.fn<(...args: any[]) => any>().mockRejectedValue(error);
    const page = {
      goto,
      isClosed: vi.fn<(...args: any[]) => any>().mockReturnValue(false),
    } as unknown as Page;

    await expect(navigateToAccountsPage(page, { retryDelayMs: 0 })).rejects.toBe(error);
    expect(goto).toHaveBeenCalledOnce();
  });
});
