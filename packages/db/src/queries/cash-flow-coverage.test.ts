import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { schema } from "../index";
import { listMonthsOfYear } from "../shared/cash-flow-coverage";
import {
  createTestDb,
  resetTestDb,
  closeTestDb,
  TEST_GROUP_ID,
  createTestGroup,
  createTestGroupCashFlowPeriod,
} from "../test-helpers";
import { getFinancialMetrics } from "./analytics";
import { getAvailableMonths, getMonthCoverages, getMonthlySummaries } from "./summary";

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Item = Parameters<typeof createTestGroupCashFlowPeriod>[1]["items"][number];
type Range = [month: string, periodStart: string, periodEnd: string];

const JAN: Range = ["2026-01", "2026-01-01", "2026-01-31"];
const FEB: Range = ["2026-02", "2026-02-01", "2026-02-28"];
const MAR: Range = ["2026-03", "2026-03-01", "2026-03-31"];

let db: Db;
let accountA: number; // in the test group
let accountX: number; // outside the test group
let sequence = 0;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(() => {
  closeTestDb(db);
});

beforeEach(async () => {
  // 2026-05-15 in JST, while UTC is still on the 14th.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-05-14T15:30:00Z"));
  await resetTestDb(db);
  await createTestGroup(db);
  accountA = await createAccount("Account A");
  accountX = await createAccount("Account X");
  await db
    .insert(schema.groupAccounts)
    .values({ groupId: TEST_GROUP_ID, accountId: accountA, ...timestamps() })
    .run();
});

afterEach(() => {
  vi.useRealTimers();
});

function timestamps() {
  const now = new Date().toISOString();
  return { createdAt: now, updatedAt: now };
}

async function createAccount(name: string): Promise<number> {
  const { id } = await db
    .insert(schema.accounts)
    .values({ mfId: `mf_${name}`, name, type: "bank", ...timestamps() })
    .returning({ id: schema.accounts.id })
    .get();
  return id;
}

/** Inserts a transaction and returns its saved-view item with the stored values unchanged. */
async function createTransaction(
  date: string,
  amount: number,
  type: "income" | "expense" | "transfer",
  { accountId = accountA, target }: { accountId?: number; target?: number } = {},
): Promise<Item> {
  const mfId = `tx_${++sequence}`;
  const isTransfer = type === "transfer";
  const row = { mfId, type, isTransfer, isExcludedFromCalculation: isTransfer };
  await db
    .insert(schema.transactions)
    .values({
      ...row,
      date,
      accountId,
      amount,
      category: "Category A",
      description: "Test transaction",
      transferTargetAccountId: target ?? null,
      ...timestamps(),
    })
    .run();
  return row;
}

async function fetchPeriod(
  groupId: string,
  [month, periodStart, periodEnd]: Range,
  items: Item[] = [],
) {
  if (groupId === "0") {
    await db
      .insert(schema.cashFlowPeriods)
      .values({ month, periodStart, periodEnd, transactionCount: items.length, ...timestamps() })
      .run();
    return;
  }
  await createTestGroupCashFlowPeriod(db, { groupId, month, periodStart, periodEnd, items });
}

describe.each([
  ["グループ選択なし", "0"],
  ["ユーザーグループ", TEST_GROUP_ID],
])("取得範囲(%s)", (_label, groupId) => {
  it.each<[string, Range[], string]>([
    ["未取得", [], "none"],
    ["月の途中まで", [["2026-03", "2026-03-01", "2026-03-20"]], "partial"],
    ["明細0件で取得済み", [MAR], "complete"],
    [
      "暦月とずれた2期間で全日を取得",
      [
        ["2026-03", "2026-02-25", "2026-03-24"],
        ["2026-04", "2026-03-25", "2026-04-24"],
      ],
      "complete",
    ],
    ["暦月とずれた1期間だけ", [["2026-03", "2026-02-25", "2026-03-24"]], "partial"],
    [
      "期間の間が1日抜ける",
      [
        ["2026-03", "2026-03-01", "2026-03-14"],
        ["2026-04", "2026-03-16", "2026-03-31"],
      ],
      "partial",
    ],
    ["期間名だけが対象月", [["2026-03", "2026-02-01", "2026-02-28"]], "none"],
  ])("明細がない月: %s", async (_case, ranges, coverage) => {
    for (const range of ranges) await fetchPeriod(groupId, range);

    expect(await getMonthCoverages(["2026-03"], groupId, db)).toEqual([
      { month: "2026-03", coverage },
    ]);
  });

  it("取得記録がなく明細だけある月はpartial", async () => {
    await createTransaction("2026-03-10", 1_000, "expense");

    expect(await getMonthCoverages(["2026-03"], groupId, db)).toEqual([
      { month: "2026-03", coverage: "partial" },
    ]);
  });

  it("別の表示の取得記録は使わない", async () => {
    await fetchPeriod(groupId === "0" ? TEST_GROUP_ID : "0", MAR);

    expect(await getMonthCoverages(["2026-03"], groupId, db)).toEqual([
      { month: "2026-03", coverage: "none" },
    ]);
  });

  it.each([
    ["今日まで", "2026-05-15", "complete"],
    ["昨日まで", "2026-05-14", "partial"],
  ])("当月はJSTの%sの取得で判定する", async (_case, periodEnd, coverage) => {
    await fetchPeriod(groupId, ["2026-05", "2026-05-01", periodEnd]);

    expect(await getMonthCoverages(["2026-05"], groupId, db)).toEqual([
      { month: "2026-05", coverage },
    ]);
  });

  it("最初の明細の月から当月までを、未取得月を除いて返す", async () => {
    await fetchPeriod(groupId, JAN);
    await fetchPeriod(groupId, FEB, [await createTransaction("2026-02-10", 1_000, "expense")]);
    await fetchPeriod(groupId, MAR);
    await fetchPeriod(groupId, ["2026-05", "2026-05-01", "2026-05-14"]);
    const listed = [
      { month: "2026-05", coverage: "partial" },
      { month: "2026-03", coverage: "complete" },
      { month: "2026-02", coverage: "complete" },
    ];
    const zero = { totalIncome: 0, totalExpense: 0, netIncome: 0 };

    expect(await getAvailableMonths(groupId, db)).toEqual(listed);
    expect(await getMonthlySummaries({ groupId }, db)).toEqual([
      { ...listed[0], ...zero },
      { ...listed[1], ...zero },
      { ...listed[2], totalIncome: 0, totalExpense: 1_000, netIncome: -1_000 },
    ]);
    // Months outside the list are still answered.
    expect(await getMonthCoverages(["2026-01", "2026-04"], groupId, db)).toEqual([
      { month: "2026-01", coverage: "complete" },
      { month: "2026-04", coverage: "none" },
    ]);
  });

  it("明細がなければ取得済みでも月を返さない", async () => {
    await fetchPeriod(groupId, MAR);

    expect(await getAvailableMonths(groupId, db)).toEqual([]);
    expect(await getMonthlySummaries({ groupId }, db)).toEqual([]);
  });

  it.each([
    ["未取得", false, "partial"],
    ["取得済み", true, "complete"],
  ])("%sの月でミラー振替は1回だけ数え、振替だけの月も返す", async (_case, fetched, coverage) => {
    const outside = { accountId: accountX, target: accountA };
    const income = await createTransaction("2026-02-10", 3_000, "income");
    const mirrored = await createTransaction("2026-02-10", 3_000, "transfer", outside);
    const transferOnly = await createTransaction("2026-03-10", 500, "transfer", outside);
    if (fetched) {
      await fetchPeriod(groupId, FEB, [income, mirrored]);
      // A group view lists a transfer coming from outside the group as an expense.
      await fetchPeriod(groupId, MAR, [
        groupId === "0"
          ? transferOnly
          : {
              ...transferOnly,
              type: "expense",
              isTransfer: false,
              isExcludedFromCalculation: false,
            },
      ]);
    }
    const transferExpense = groupId === "0" ? 0 : 500;

    expect(await getMonthlySummaries({ groupId }, db)).toEqual([
      {
        month: "2026-03",
        coverage,
        totalIncome: 0,
        totalExpense: transferExpense,
        netIncome: 0 - transferExpense,
      },
      { month: "2026-02", coverage, totalIncome: 3_000, totalExpense: 0, netIncome: 3_000 },
    ]);
  });

  it("集計の開始月は、1年前の応当日より前の明細も含める", async () => {
    await fetchPeriod(
      groupId,
      ["2025-05", "2025-05-01", "2025-05-31"],
      [await createTransaction("2025-05-01", 6_000, "expense")],
    );

    const metrics = await getFinancialMetrics(groupId, db);

    expect(metrics?.balance.trend).toMatchObject([{ month: "2025-05", expense: 6_000 }]);
  });

  it("月平均は当月を除く掲載月数で割り、0円の取得済み月を数え未取得月を数えない", async () => {
    await fetchPeriod(groupId, FEB, [await createTransaction("2026-02-10", 6_000, "expense")]);
    await fetchPeriod(groupId, MAR);
    await createTransaction("2026-05-10", 900, "expense");

    const metrics = await getFinancialMetrics(groupId, db);

    expect(metrics?.savings.monthlyExpenseAvg).toBe(3_000);
    expect(metrics?.spending.monthlyAverage).toBe(3_000);
    expect(metrics?.balance.monthlyExpense).toBe(3_000);
    expect(metrics?.balance.trend.map(({ month }) => month)).toEqual(["2026-02", "2026-03"]);
  });
});

it("保存済み表示が隠す明細は、そのグループの明細に数えない", async () => {
  await createTransaction("2026-03-10", 1_000, "expense");
  await fetchPeriod(TEST_GROUP_ID, MAR);

  expect(await getAvailableMonths(TEST_GROUP_ID, db)).toEqual([]);
});

it("年の月の一覧は古い順で、未来の月を含めない", () => {
  expect(listMonthsOfYear(2026)).toEqual(["2026-01", "2026-02", "2026-03", "2026-04", "2026-05"]);
  expect(listMonthsOfYear("2025")).toHaveLength(12);
  expect(listMonthsOfYear(2027)).toEqual([]);
});
