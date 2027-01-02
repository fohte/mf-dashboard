import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { schema } from "../index";
import {
  createTestDb,
  resetTestDb,
  closeTestDb,
  TEST_GROUP_ID,
  createTestGroup,
  createTestGroupCashFlowPeriod,
} from "../test-helpers";
import {
  getMonthlySummaryByMonth,
  getMonthlyCategoryTotals,
  getYearToDateSummary,
  getExpenseByFixedVariable,
  getLatestMonthlySummary,
  getMonthlySummaries,
  getAvailableMonths,
  // 内部関数（ユニットテスト用）
  buildIncludedTransactionCondition,
  buildOutsideTransferCondition,
  buildGroupTransactionCondition,
  buildRegularIncomeSum,
  buildExpenseSum,
  getDeduplicatedTransferIncome,
  getDeduplicatedTransferExpense,
} from "./summary";
import { getTransactions, getTransactionsByAccountId, getTransactionsByMonth } from "./transaction";

type Db = Awaited<ReturnType<typeof createTestDb>>;
let db: Db;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(() => {
  closeTestDb(db);
});

beforeEach(async () => {
  await resetTestDb(db);
  await createTestGroup(db);
});

async function createTestAccount(name: string): Promise<number> {
  const now = new Date().toISOString();
  const account = await db
    .insert(schema.accounts)
    .values({
      mfId: `mf_${name}`,
      name,
      type: "bank",
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();

  await db
    .insert(schema.groupAccounts)
    .values({
      groupId: TEST_GROUP_ID,
      accountId: account.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return account.id;
}

const GROUP_NONE_ID = "0";

async function createExternalAccount(name: string): Promise<number> {
  const now = new Date().toISOString();
  const account = await db
    .insert(schema.accounts)
    .values({
      mfId: `mf_external_${name}`,
      name,
      type: "bank",
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();

  // External accounts belong ONLY to "グループ選択なし" (GROUP_NONE_ID = "0")
  // This makes them external entities for getExternalEntityAccountIds
  await db
    .insert(schema.groups)
    .values({
      id: GROUP_NONE_ID,
      name: "グループ選択なし",
      isCurrent: false,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();

  await db
    .insert(schema.groupAccounts)
    .values({
      groupId: GROUP_NONE_ID,
      accountId: account.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return account.id;
}

async function createTransaction(data: {
  accountId: number | null;
  date: string;
  amount: number;
  type: "income" | "expense" | "transfer";
  category?: string;
  subCategory?: string;
  transferTargetAccountId?: number;
  isExcludedFromCalculation?: boolean;
  isTransfer?: boolean;
}): Promise<string> {
  const now = new Date().toISOString();
  const mfId = `tx_${Date.now()}_${Math.random()}`;
  await db
    .insert(schema.transactions)
    .values({
      mfId,
      date: data.date,
      accountId: data.accountId,
      category: data.category ?? null,
      subCategory: data.subCategory ?? null,
      description: "Test transaction",
      amount: data.amount,
      type: data.type,
      isTransfer: data.isTransfer ?? data.type === "transfer",
      isExcludedFromCalculation: data.isExcludedFromCalculation ?? data.type === "transfer",
      transferTargetAccountId: data.transferTargetAccountId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return mfId;
}

async function createSpendingTarget(
  categoryName: string,
  type: "fixed" | "variable",
  largeCategoryId: number,
) {
  const now = new Date().toISOString();
  await db
    .insert(schema.spendingTargets)
    .values({
      groupId: TEST_GROUP_ID,
      categoryName,
      type,
      largeCategoryId,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

describe("getMonthlySummaryByMonth", () => {
  it("取得済み日付は保存表示、同じ暦月の未取得日付は従来の集計を使う", async () => {
    const accountId = await createTestAccount("Bank A");
    const displayedTransferId = await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 7_000,
      type: "transfer",
      transferTargetAccountId: await createExternalAccount("External A"),
    });
    await createTransaction({
      accountId,
      date: "2025-04-16",
      amount: 90_000,
      type: "income",
      category: "Hidden category",
    });
    const excludedId = await createTransaction({
      accountId,
      date: "2025-04-17",
      amount: 40_000,
      type: "expense",
      category: "Raw excluded category",
    });
    await createTransaction({
      accountId,
      date: "2025-04-10",
      amount: 2_000,
      type: "income",
      category: "Uncovered income",
    });
    await createSpendingTarget("Displayed fixed category", "fixed", 1);
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-04",
      periodStart: "2025-04-14",
      periodEnd: "2025-04-20",
      items: [
        {
          mfId: displayedTransferId,
          type: "expense",
          category: "Displayed fixed category",
          subCategory: "Displayed subcategory",
        },
        {
          mfId: excludedId,
          type: "expense",
          category: "Displayed excluded category",
          isExcludedFromCalculation: true,
        },
      ],
    });

    const summary = await getMonthlySummaryByMonth("2025-04", undefined, db);
    expect(summary).toMatchObject({ totalIncome: 2_000, totalExpense: 7_000, netIncome: -5_000 });
    const displayedTransactions = await getTransactionsByMonth("2025-04", undefined, db);
    const displayedIncome = displayedTransactions
      .filter(
        ({ type, isTransfer, isExcludedFromCalculation }) =>
          type === "income" && !isTransfer && !isExcludedFromCalculation,
      )
      .reduce((total, { amount }) => total + amount, 0);
    const displayedExpense = displayedTransactions
      .filter(
        ({ type, isTransfer, isExcludedFromCalculation }) =>
          type === "expense" && !isTransfer && !isExcludedFromCalculation,
      )
      .reduce((total, { amount }) => total + amount, 0);
    expect({ displayedIncome, displayedExpense }).toEqual({
      displayedIncome: 2_000,
      displayedExpense: 7_000,
    });
    expect(await getMonthlyCategoryTotals("2025-04", undefined, db)).toEqual([
      {
        month: "2025-04",
        category: "Uncovered income",
        type: "income",
        totalAmount: 2_000,
      },
      {
        month: "2025-04",
        category: "Displayed fixed category",
        type: "expense",
        totalAmount: 7_000,
      },
    ]);
    expect(await getExpenseByFixedVariable("2025-04", undefined, db)).toMatchObject({
      fixed: { total: 7_000 },
      variable: { total: 0 },
    });
    expect(await getYearToDateSummary({ year: 2025 }, db)).toMatchObject({
      totalIncome: 2_000,
      totalExpense: 7_000,
      balance: -5_000,
      monthCount: 1,
    });
    expect(
      (await getMonthlySummaries(undefined, db)).find(({ month }) => month === "2025-04"),
    ).toMatchObject({ totalIncome: 2_000, totalExpense: 7_000, netIncome: -5_000 });
  });

  it("取得済み期間に明細がない月は元の明細を除外して0円を返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-05-15",
      amount: 12_000,
      type: "expense",
      category: "Hidden category",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-05",
      periodStart: "2025-05-01",
      periodEnd: "2025-05-31",
      items: [],
    });

    await expect(getMonthlySummaryByMonth("2025-05", undefined, db)).resolves.toMatchObject({
      totalIncome: 0,
      totalExpense: 0,
      netIncome: 0,
    });
    await expect(getMonthlyCategoryTotals("2025-05", undefined, db)).resolves.toEqual([]);
  });

  it("口座がないグループでは保存期間のない月を未取得として扱う", async () => {
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-05",
      periodStart: "2025-05-01",
      periodEnd: "2025-05-31",
      items: [],
    });

    await expect(getMonthlySummaryByMonth("2025-05", undefined, db)).resolves.toMatchObject({
      totalIncome: 0,
      totalExpense: 0,
    });
    await expect(getMonthlySummaryByMonth("2025-06", undefined, db)).resolves.toBeUndefined();
  });

  it("取引日の期間範囲で判定し、月選択肢の開始月は変えない", async () => {
    const accountId = await createTestAccount("Bank A");
    const displayedTransactionId = await createTransaction({
      accountId,
      date: "2025-04-10",
      amount: 4_000,
      type: "transfer",
    });
    await createTransaction({
      accountId,
      date: "2025-04-26",
      amount: 2_500,
      type: "expense",
      category: "Uncovered expense",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-03",
      periodStart: "2025-03-26",
      periodEnd: "2025-04-25",
      items: [
        {
          mfId: displayedTransactionId,
          type: "income",
          category: "Displayed income",
        },
      ],
    });

    expect(
      (await getTransactionsByMonth("2025-04", undefined, db)).map(({ date }) => date).sort(),
    ).toEqual(["2025-04-10", "2025-04-26"]);
    await expect(getMonthlySummaryByMonth("2025-04", undefined, db)).resolves.toMatchObject({
      totalIncome: 4_000,
      totalExpense: 2_500,
    });
    const availableMonths = await getAvailableMonths(undefined, db);
    expect(availableMonths.some(({ month }) => month === "2025-04")).toBe(true);
    expect(availableMonths.some(({ month }) => month === "2025-03")).toBe(false);
  });

  it("取得済み表示で片方だけに現れる mirror 明細を1回だけ集計する", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");
    await createTransaction({
      accountId: externalAccountId,
      date: "2025-06-15",
      amount: 10_000,
      type: "transfer",
      transferTargetAccountId: accountId,
    });
    const normalTransactionId = await createTransaction({
      accountId,
      date: "2025-06-15",
      amount: 10_000,
      type: "expense",
      category: "Displayed expense",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-06",
      periodStart: "2025-06-01",
      periodEnd: "2025-06-30",
      items: [
        {
          mfId: normalTransactionId,
          type: "expense",
          category: "Displayed expense",
        },
      ],
    });

    await expect(getMonthlySummaryByMonth("2025-06", undefined, db)).resolves.toMatchObject({
      totalExpense: 10_000,
      totalIncome: 0,
    });
    await expect(getTransactionsByMonth("2025-06", undefined, db)).resolves.toMatchObject([
      { mfId: normalTransactionId, type: "expense", category: "Displayed expense" },
    ]);
  });

  it("未取得日の振替収入は外部の通常明細で置き換えず、振替のみも数える", async () => {
    const accountId = await createTestAccount("Bank A");
    const mirroredTargetId = await createExternalAccount("External A");
    const transferOnlyTargetId = await createExternalAccount("External B");
    await createTransaction({
      accountId,
      date: "2025-07-15",
      amount: 10_000,
      type: "transfer",
      transferTargetAccountId: mirroredTargetId,
    });
    await createTransaction({
      accountId: mirroredTargetId,
      date: "2025-07-15",
      amount: 10_000,
      type: "expense",
      category: "External expense",
    });
    await createTransaction({
      accountId,
      date: "2025-07-16",
      amount: 8_000,
      type: "transfer",
      transferTargetAccountId: transferOnlyTargetId,
    });

    await expect(getMonthlySummaryByMonth("2025-07", undefined, db)).resolves.toMatchObject({
      totalIncome: 18_000,
      totalExpense: 0,
    });
  });

  it("未取得日の月別収支は振替支出の mirror を除外し、振替のみも数える", async () => {
    const accountId = await createTestAccount("Bank A");
    const mirroredExpenseTargetId = await createExternalAccount("External C");
    const transferOnlyExpenseSourceId = await createExternalAccount("External D");
    await createTransaction({
      accountId: mirroredExpenseTargetId,
      date: "2025-07-17",
      amount: 12_000,
      type: "transfer",
      transferTargetAccountId: accountId,
    });
    await createTransaction({
      accountId,
      date: "2025-07-17",
      amount: 12_000,
      type: "expense",
      category: "Mirrored group expense",
    });
    await createTransaction({
      accountId: transferOnlyExpenseSourceId,
      date: "2025-07-18",
      amount: 7_000,
      type: "transfer",
      transferTargetAccountId: accountId,
    });

    await expect(getMonthlySummaryByMonth("2025-07", undefined, db)).resolves.toMatchObject({
      totalIncome: 0,
      totalExpense: 19_000,
    });
  });

  it("未取得日の分類別合計は mirror 振替を通常明細と別に集計する", async () => {
    const accountId = await createTestAccount("Bank A");
    const mirroredExpenseTargetId = await createExternalAccount("External C");
    const transferOnlyExpenseSourceId = await createExternalAccount("External D");
    await createTransaction({
      accountId: mirroredExpenseTargetId,
      date: "2025-07-17",
      amount: 12_000,
      type: "transfer",
      transferTargetAccountId: accountId,
    });
    await createTransaction({
      accountId,
      date: "2025-07-17",
      amount: 12_000,
      type: "expense",
      category: "Mirrored group expense",
    });
    await createTransaction({
      accountId: transferOnlyExpenseSourceId,
      date: "2025-07-18",
      amount: 7_000,
      type: "transfer",
      transferTargetAccountId: accountId,
    });

    const categoryTotals = await getMonthlyCategoryTotals("2025-07", undefined, db);
    expect(
      categoryTotals.find(({ category, type }) => category === "支出" && type === "expense")
        ?.totalAmount,
    ).toBe(19_000);
    expect(
      categoryTotals.find(
        ({ category, type }) => category === "Mirrored group expense" && type === "expense",
      )?.totalAmount,
    ).toBe(12_000);
    expect(
      categoryTotals
        .filter(({ type }) => type === "expense")
        .reduce((total, category) => total + category.totalAmount, 0),
    ).toBe(31_000);
  });

  it("取得済み表示に片方だけある同額の支出を各収支集計で一度だけ数える", async () => {
    const firstAccountId = await createTestAccount("Bank A");
    const secondAccountId = await createTestAccount("Bank B");
    const displayedTransactionId = await createTransaction({
      accountId: firstAccountId,
      date: "2025-08-15",
      amount: 15_000,
      type: "expense",
      category: "Shared expense",
    });
    await createTransaction({
      accountId: secondAccountId,
      date: "2025-08-15",
      amount: 15_000,
      type: "expense",
      category: "Shared expense",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-08",
      periodStart: "2025-08-01",
      periodEnd: "2025-08-31",
      items: [
        {
          mfId: displayedTransactionId,
          type: "expense",
          category: "Shared expense",
        },
      ],
    });

    await expect(getMonthlySummaryByMonth("2025-08", undefined, db)).resolves.toMatchObject({
      totalExpense: 15_000,
      totalIncome: 0,
    });
    await expect(getYearToDateSummary({ year: 2025 }, db)).resolves.toMatchObject({
      totalExpense: 15_000,
      totalIncome: 0,
      balance: -15_000,
    });
    await expect(getMonthlyCategoryTotals("2025-08", undefined, db)).resolves.toEqual([
      {
        month: "2025-08",
        category: "Shared expense",
        type: "expense",
        totalAmount: 15_000,
      },
    ]);
    await expect(getTransactions({}, db)).resolves.toMatchObject([
      { mfId: displayedTransactionId, category: "Shared expense", type: "expense" },
    ]);
    await expect(getTransactionsByMonth("2025-08", undefined, db)).resolves.toMatchObject([
      { mfId: displayedTransactionId, category: "Shared expense", type: "expense" },
    ]);
    await expect(getTransactionsByAccountId(firstAccountId, undefined, db)).resolves.toMatchObject([
      { mfId: displayedTransactionId, category: "Shared expense", type: "expense" },
    ]);
    await expect(getTransactionsByAccountId(secondAccountId, undefined, db)).resolves.toEqual([]);
    await expect(getExpenseByFixedVariable("2025-08", undefined, db)).resolves.toMatchObject({
      variable: { total: 15_000, categories: [{ category: "Shared expense", amount: 15_000 }] },
    });
  });

  it("指定月の収支サマリーを返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 500000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 50000,
      type: "expense",
      category: "食費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-25",
      amount: 30000,
      type: "expense",
      category: "交通費",
    });

    const result = await getMonthlySummaryByMonth("2025-04", undefined, db);

    expect(result).toBeDefined();
    expect(result!.month).toBe("2025-04");
    expect(result!.groupId).toBe(TEST_GROUP_ID);
    expect(result!.totalIncome).toBe(500000);
    expect(result!.totalExpense).toBe(80000);
    expect(result!.netIncome).toBe(420000);
  });

  it("データがない月はundefinedを返す", async () => {
    const result = await getMonthlySummaryByMonth("2099-01", undefined, db);
    expect(result).toBeUndefined();
  });

  it("グループがない場合はundefinedを返す", async () => {
    await resetTestDb(db);
    const result = await getMonthlySummaryByMonth("2025-04", undefined, db);
    expect(result).toBeUndefined();
  });

  it("グループ内からグループ外への振替は収入としてカウントされる（共通グループなし）", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // Transfer from internal to external (counted as income when no common group)
    // グループ内(accountId)→グループ外(externalAccountId)への振替
    const now = new Date().toISOString();
    await db
      .insert(schema.transactions)
      .values({
        mfId: `mf-transfer-${Date.now()}`,
        accountId: accountId,
        date: "2025-04-15",
        amount: 100000,
        type: "transfer",
        description: "Group to External",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: externalAccountId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const result = await getMonthlySummaryByMonth("2025-04", undefined, db);

    expect(result).toBeDefined();
    expect(result!.totalIncome).toBe(100000);
    expect(result!.totalExpense).toBe(0);
  });

  it("収入と支出が混在する月の計算が正しい", async () => {
    const accountId = await createTestAccount("Bank A");

    await createTransaction({
      accountId,
      date: "2025-04-10",
      amount: 300000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "expense",
      category: "家賃",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 50000,
      type: "income",
      category: "副業",
    });
    await createTransaction({
      accountId,
      date: "2025-04-25",
      amount: 20000,
      type: "expense",
      category: "食費",
    });

    const result = await getMonthlySummaryByMonth("2025-04", undefined, db);

    expect(result!.totalIncome).toBe(350000);
    expect(result!.totalExpense).toBe(120000);
    expect(result!.netIncome).toBe(230000);
  });
});

describe("getMonthlyCategoryTotals", () => {
  it("カテゴリ別の集計を返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 30000,
      type: "expense",
      category: "食費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 20000,
      type: "expense",
      category: "食費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-25",
      amount: 10000,
      type: "expense",
      category: "交通費",
    });

    const result = await getMonthlyCategoryTotals("2025-04", undefined, db);

    expect(result).toHaveLength(2);
    const foodCategory = result.find((r) => r.category === "食費");
    expect(foodCategory).toBeDefined();
    expect(foodCategory!.totalAmount).toBe(50000);
    expect(foodCategory!.type).toBe("expense");

    const transportCategory = result.find((r) => r.category === "交通費");
    expect(transportCategory).toBeDefined();
    expect(transportCategory!.totalAmount).toBe(10000);
  });

  it("収入と支出を分けて集計する", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 500000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 30000,
      type: "expense",
      category: "食費",
    });

    const result = await getMonthlyCategoryTotals("2025-04", undefined, db);

    const incomeCategory = result.find((r) => r.type === "income");
    expect(incomeCategory).toBeDefined();
    expect(incomeCategory!.category).toBe("給与");
    expect(incomeCategory!.totalAmount).toBe(500000);

    const expenseCategory = result.find((r) => r.type === "expense");
    expect(expenseCategory).toBeDefined();
    expect(expenseCategory!.category).toBe("食費");
    expect(expenseCategory!.totalAmount).toBe(30000);
  });

  it("グループがない場合は空配列を返す", async () => {
    await resetTestDb(db);
    const result = await getMonthlyCategoryTotals("2025-04", undefined, db);
    expect(result).toEqual([]);
  });

  it("グループ内からグループ外への振替は収入カテゴリに変換される（共通グループなし）", async () => {
    // getMonthlySummaryByMonthと同様に、グループ内→グループ外への振替は収入としてカウント
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // グループ内→グループ外への振替（収入として扱われる）
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "transfer",
      transferTargetAccountId: externalAccountId,
    });

    const result = await getMonthlyCategoryTotals("2025-04", undefined, db);

    const incomeCategory = result.find((r) => r.category === "収入");
    expect(incomeCategory).toBeDefined();
    expect(incomeCategory!.type).toBe("income");
    expect(incomeCategory!.totalAmount).toBe(100000);
  });

  it("重複振替は両方カウントされる（Money Forward本家と同じ挙動）", async () => {
    // Money Forward本家のカテゴリ別表示では振替の重複が表示される
    // getMonthlySummaryByMonth（収支サマリー）は重複除去するが、
    // getMonthlyCategoryTotals（カテゴリ別）は重複を含めて表示する
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // 同じ日、同じ金額、同じアカウント間の振替が2件（重複）
    // グループ内→グループ外への振替（収入として扱われる）
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 50000,
      type: "transfer",
      transferTargetAccountId: externalAccountId,
    });
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 50000,
      type: "transfer",
      transferTargetAccountId: externalAccountId,
    });

    const result = await getMonthlyCategoryTotals("2025-04", undefined, db);

    // カテゴリ別では重複が含まれる（100000 = 50000 × 2）
    const incomeCategory = result.find((r) => r.category === "収入");
    expect(incomeCategory).toBeDefined();
    expect(incomeCategory!.totalAmount).toBe(100000);
  });

  it("グループ外からグループ内への振替は支出カテゴリになる（共通グループなし）", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // グループ外（external）→グループ内（account）への振替
    const now = new Date().toISOString();
    await db
      .insert(schema.transactions)
      .values({
        mfId: `mf-transfer-${Date.now()}`,
        accountId: externalAccountId,
        date: "2025-04-15",
        amount: 80000,
        type: "transfer",
        description: "External to Group",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: accountId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const result = await getMonthlyCategoryTotals("2025-04", undefined, db);

    // グループ外→グループ内への振替は支出としてカウント
    const expenseCategory = result.find((r) => r.category === "支出");
    expect(expenseCategory).toBeDefined();
    expect(expenseCategory!.type).toBe("expense");
    expect(expenseCategory!.totalAmount).toBe(80000);
  });
});

describe("getYearToDateSummary", () => {
  it("年間の収支サマリーを返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 500000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-05-15",
      amount: 500000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 100000,
      type: "expense",
      category: "家賃",
    });
    await createTransaction({
      accountId,
      date: "2025-05-20",
      amount: 100000,
      type: "expense",
      category: "家賃",
    });

    const result = await getYearToDateSummary({ year: 2025 }, db);

    expect(result.year).toBe(2025);
    expect(result.totalIncome).toBe(1000000);
    expect(result.totalExpense).toBe(200000);
    expect(result.balance).toBe(800000);
    expect(result.monthCount).toBe(2);
  });

  it("データがない年は0を返す", async () => {
    const result = await getYearToDateSummary({ year: 2099 }, db);

    expect(result.year).toBe(2099);
    expect(result.totalIncome).toBe(0);
    expect(result.totalExpense).toBe(0);
    expect(result.balance).toBe(0);
    expect(result.monthCount).toBe(0);
  });

  it("グループがない場合は0を返す", async () => {
    await resetTestDb(db);
    const result = await getYearToDateSummary({ year: 2025 }, db);

    expect(result.totalIncome).toBe(0);
    expect(result.totalExpense).toBe(0);
    expect(result.balance).toBe(0);
    expect(result.monthCount).toBe(0);
  });

  it("yearを指定しない場合は現在年を使用する", async () => {
    vi.useFakeTimers({ now: new Date("2025-12-31T15:00:00.000Z") });
    try {
      const accountId = await createTestAccount("Bank A");
      await createTransaction({
        accountId,
        date: "2026-01-15",
        amount: 100000,
        type: "income",
        category: "給与",
      });

      const result = await getYearToDateSummary(undefined, db);

      expect(result.year).toBe(2026);
      expect(result.totalIncome).toBe(100000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("異なる年のデータは含まれない", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2024-12-15",
      amount: 500000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 300000,
      type: "income",
      category: "給与",
    });

    const result = await getYearToDateSummary({ year: 2025 }, db);

    expect(result.totalIncome).toBe(300000);
    expect(result.monthCount).toBe(1);
  });

  it("グループ内からグループ外への振替は収入に含まれる（重複除去あり）", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // 通常の収入
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 500000,
      type: "income",
      category: "給与",
    });

    // グループ内→グループ外への振替（収入として扱われる）
    const now = new Date().toISOString();
    await db
      .insert(schema.transactions)
      .values({
        mfId: `mf-transfer-income-${Date.now()}`,
        accountId: accountId,
        date: "2025-04-20",
        amount: 100000,
        type: "transfer",
        description: "Group to External",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: externalAccountId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // 同じ振替の重複レコード（重複除去される）
    await db
      .insert(schema.transactions)
      .values({
        mfId: `mf-transfer-income-dup-${Date.now()}`,
        accountId: accountId,
        date: "2025-04-20",
        amount: 100000,
        type: "transfer",
        description: "Group to External (dup)",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: externalAccountId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const result = await getYearToDateSummary({ year: 2025 }, db);

    // 通常収入500000 + 振替収入100000（重複除去済み）= 600000
    expect(result.totalIncome).toBe(600000);
  });
});

describe("getExpenseByFixedVariable", () => {
  it("固定費と変動費を分類して返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createSpendingTarget("家賃", "fixed", 1);
    await createSpendingTarget("水道光熱費", "fixed", 2);

    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "expense",
      category: "家賃",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 15000,
      type: "expense",
      category: "水道光熱費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-25",
      amount: 50000,
      type: "expense",
      category: "食費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-28",
      amount: 10000,
      type: "expense",
      category: "交通費",
    });

    const result = await getExpenseByFixedVariable("2025-04", undefined, db);

    expect(result.fixed.total).toBe(115000);
    expect(result.fixed.categories).toHaveLength(2);
    expect(result.fixed.categories[0].category).toBe("家賃");
    expect(result.fixed.categories[0].amount).toBe(100000);

    expect(result.variable.total).toBe(60000);
    expect(result.variable.categories).toHaveLength(2);
    expect(result.variable.categories[0].category).toBe("食費");
    expect(result.variable.categories[0].amount).toBe(50000);
  });

  it("固定費の設定がない場合は全て変動費になる", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "expense",
      category: "家賃",
    });
    await createTransaction({
      accountId,
      date: "2025-04-25",
      amount: 50000,
      type: "expense",
      category: "食費",
    });

    const result = await getExpenseByFixedVariable("2025-04", undefined, db);

    expect(result.fixed.total).toBe(0);
    expect(result.fixed.categories).toHaveLength(0);
    expect(result.variable.total).toBe(150000);
    expect(result.variable.categories).toHaveLength(2);
  });

  it("グループがない場合は空の結果を返す", async () => {
    await resetTestDb(db);
    const result = await getExpenseByFixedVariable("2025-04", undefined, db);

    expect(result.fixed.total).toBe(0);
    expect(result.fixed.categories).toHaveLength(0);
    expect(result.variable.total).toBe(0);
    expect(result.variable.categories).toHaveLength(0);
  });

  it("収入は分類に含まれない", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 500000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 30000,
      type: "expense",
      category: "食費",
    });

    const result = await getExpenseByFixedVariable("2025-04", undefined, db);

    expect(result.fixed.total).toBe(0);
    expect(result.variable.total).toBe(30000);
  });

  it("カテゴリは金額順にソートされる", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 10000,
      type: "expense",
      category: "交通費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 50000,
      type: "expense",
      category: "食費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-25",
      amount: 30000,
      type: "expense",
      category: "娯楽",
    });

    const result = await getExpenseByFixedVariable("2025-04", undefined, db);

    expect(result.variable.categories[0].category).toBe("食費");
    expect(result.variable.categories[1].category).toBe("娯楽");
    expect(result.variable.categories[2].category).toBe("交通費");
  });

  it("グループ内からグループ外への振替は収入であり、支出の固定費/変動費には含まれない", async () => {
    // グループ内→グループ外への振替は収入としてカウントされるため、
    // 支出の固定費/変動費分類には含まれない
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // 通常の支出
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 30000,
      type: "expense",
      category: "食費",
    });

    // グループ内からグループ外への振替（収入として扱われるため支出には含まれない）
    await createTransaction({
      accountId,
      date: "2025-04-20",
      amount: 50000,
      type: "transfer",
      transferTargetAccountId: externalAccountId,
    });

    const result = await getExpenseByFixedVariable("2025-04", undefined, db);

    // 食費30000のみ（振替は収入なので支出には含まれない）
    expect(result.variable.total).toBe(30000);

    // 「支出」カテゴリは存在しない（振替は収入扱い）
    const expenseCategory = result.variable.categories.find((c) => c.category === "支出");
    expect(expenseCategory).toBeUndefined();
  });
});

describe("getLatestMonthlySummary", () => {
  it("最新月のサマリーを返す", async () => {
    vi.useFakeTimers({ now: new Date("2025-12-31T15:00:00.000Z") });
    try {
      const accountId = await createTestAccount("Bank A");
      await createTransaction({
        accountId,
        date: "2026-01-15",
        amount: 100000,
        type: "income",
        category: "給与",
      });

      const result = await getLatestMonthlySummary(undefined, db);

      expect(result).toBeDefined();
      expect(result!.month).toBe("2026-01");
      expect(result!.totalIncome).toBe(100000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("グループがない場合はundefinedを返す", async () => {
    await resetTestDb(db);
    const result = await getLatestMonthlySummary(undefined, db);
    expect(result).toBeUndefined();
  });
});

describe("getMonthlySummaries", () => {
  it("全ての月のサマリーを返す", async () => {
    vi.useFakeTimers({ now: new Date("2025-12-31T15:00:00.000Z") });
    try {
      const accountId = await createTestAccount("Bank A");
      await createTransaction({
        accountId,
        date: "2026-01-15",
        amount: 100000,
        type: "income",
        category: "給与",
      });

      const result = await getMonthlySummaries(undefined, db);

      expect(result.length).toBeGreaterThanOrEqual(1);
      expect(result[0].month).toBe("2026-01");
    } finally {
      vi.useRealTimers();
    }
  });

  it("limitを指定すると件数が制限される", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "income",
    });
    await createTransaction({
      accountId,
      date: "2025-12-15",
      amount: 100000,
      type: "income",
    });

    const result = await getMonthlySummaries({ limit: 1 }, db);

    expect(result).toHaveLength(1);
  });

  it("グループがない場合は空配列を返す", async () => {
    await resetTestDb(db);
    const result = await getMonthlySummaries(undefined, db);
    expect(result).toEqual([]);
  });
});

describe("getAvailableMonths", () => {
  it("利用可能な月のリストを返す", async () => {
    vi.useFakeTimers({ now: new Date("2025-12-31T15:00:00.000Z") });
    try {
      const accountId = await createTestAccount("Bank A");
      await createTransaction({
        accountId,
        date: "2026-01-15",
        amount: 100000,
        type: "income",
      });

      const result = await getAvailableMonths(undefined, db);

      expect(result.length).toBeGreaterThanOrEqual(1);
      expect(result[0].month).toBe("2026-01");
    } finally {
      vi.useRealTimers();
    }
  });

  it("グループがない場合は空配列を返す", async () => {
    await resetTestDb(db);
    const result = await getAvailableMonths(undefined, db);
    expect(result).toEqual([]);
  });
});

// ============================================================
// 内部関数のユニットテスト
// ============================================================

describe("getDeduplicatedTransferIncome", () => {
  // ヘルパー関数: グループ内→グループ外への振替を作成（収入としてカウントされる）
  async function createTransferToExternal(
    groupAccountId: number,
    externalAccountId: number,
    date: string,
    amount: number,
  ) {
    const now = new Date().toISOString();
    await db
      .insert(schema.transactions)
      .values({
        mfId: `mf-transfer-${Date.now()}-${Math.random()}`,
        accountId: groupAccountId,
        date,
        amount,
        type: "transfer",
        description: "Group to External",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: externalAccountId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  it("グループ内→グループ外への振替収入を月別に集計する", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // グループ内→グループ外への振替
    await createTransferToExternal(accountId, externalAccountId, "2025-04-15", 100000);
    await createTransferToExternal(accountId, externalAccountId, "2025-04-20", 50000);

    const result = await getDeduplicatedTransferIncome(db, [accountId]);

    expect(result.get("2025-04")).toBe(150000);
  });

  it("同一日・同一金額・同一account・同一targetの振替は1件のみカウント", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // 全く同じ条件の振替を2回登録（重複）
    const now = new Date().toISOString();
    await db
      .insert(schema.transactions)
      .values({
        mfId: "mf-transfer-dup-1",
        accountId: accountId,
        date: "2025-04-15",
        amount: 100000,
        type: "transfer",
        description: "Group to External",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: externalAccountId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await db
      .insert(schema.transactions)
      .values({
        mfId: "mf-transfer-dup-2",
        accountId: accountId,
        date: "2025-04-15",
        amount: 100000,
        type: "transfer",
        description: "Group to External (dup)",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: externalAccountId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const result = await getDeduplicatedTransferIncome(db, [accountId]);

    // 重複除外されて1件分のみ
    expect(result.get("2025-04")).toBe(100000);
  });

  it("日付が異なれば別々にカウント", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    await createTransferToExternal(accountId, externalAccountId, "2025-04-15", 100000);
    await createTransferToExternal(accountId, externalAccountId, "2025-04-16", 100000);

    const result = await getDeduplicatedTransferIncome(db, [accountId]);

    expect(result.get("2025-04")).toBe(200000);
  });

  it("金額が異なれば別々にカウント", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    await createTransferToExternal(accountId, externalAccountId, "2025-04-15", 100000);
    await createTransferToExternal(accountId, externalAccountId, "2025-04-15", 50000);

    const result = await getDeduplicatedTransferIncome(db, [accountId]);

    expect(result.get("2025-04")).toBe(150000);
  });

  it("dateConditionで期間を絞り込める", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    await createTransferToExternal(accountId, externalAccountId, "2025-04-15", 100000);
    await createTransferToExternal(accountId, externalAccountId, "2025-05-15", 200000);

    const result = await getDeduplicatedTransferIncome(db, [accountId], "2025-04");

    expect(result.get("2025-04")).toBe(100000);
    expect(result.has("2025-05")).toBe(false);
  });

  it("共通グループに属するアカウントへの振替は収入としてカウントされない", async () => {
    // Money Forwardの動作: 共通グループがある場合は内部振替として収支に含めない
    const now = new Date().toISOString();
    const accountId = await createTestAccount("Bank A");

    // accountIdと同じグループに属するアカウント（共通グループがある）
    const commonGroupAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "mf_common_group",
        name: "Common Group Account",
        type: "bank",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    // TEST_GROUP_IDに登録（accountIdと同じグループ）
    await db
      .insert(schema.groupAccounts)
      .values({
        groupId: TEST_GROUP_ID,
        accountId: commonGroupAccount.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // グループ内→共通グループアカウントへの振替（共通グループあり）
    await db
      .insert(schema.transactions)
      .values({
        mfId: "mf-transfer-common",
        accountId: accountId,
        date: "2025-04-15",
        amount: 100000,
        type: "transfer",
        description: "Group to Common Group",
        isTransfer: true,
        isExcludedFromCalculation: true,
        transferTargetAccountId: commonGroupAccount.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const result = await getDeduplicatedTransferIncome(db, [accountId]);

    // 共通グループがある場合は収入としてカウントされない
    expect(result.size).toBe(0);
  });

  it("振替がない場合は空のMapを返す", async () => {
    const accountId = await createTestAccount("Bank A");

    const result = await getDeduplicatedTransferIncome(db, [accountId]);

    expect(result.size).toBe(0);
  });
});

describe("buildIncludedTransactionCondition", () => {
  it("収入・支出を含み、グループ外への振替を含める条件を構築する", async () => {
    const accountId = await createTestAccount("Bank A");
    const externalAccountId = await createExternalAccount("External");

    // 収入（含まれるべき）
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "income",
      category: "給与",
    });

    // 支出（含まれるべき）
    await createTransaction({
      accountId,
      date: "2025-04-16",
      amount: 30000,
      type: "expense",
      category: "食費",
    });

    // グループ外への振替（含まれるべき）
    await createTransaction({
      accountId,
      date: "2025-04-17",
      amount: 50000,
      type: "transfer",
      transferTargetAccountId: externalAccountId,
    });

    const condition = buildIncludedTransactionCondition([accountId]);
    const results = await db.select().from(schema.transactions).where(condition).all();

    expect(results).toHaveLength(3);
  });

  it("計算除外フラグが立っている非振替トランザクションは除外される", async () => {
    const accountId = await createTestAccount("Bank A");

    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "income",
      category: "給与",
      isExcludedFromCalculation: true,
    });

    const condition = buildIncludedTransactionCondition([accountId]);
    const results = await db.select().from(schema.transactions).where(condition).all();

    expect(results).toHaveLength(0);
  });
});

describe("buildOutsideTransferCondition", () => {
  it("グループ外からグループ内への振替を検出する", async () => {
    const now = new Date().toISOString();
    const groupAccountId = await createTestAccount("Group Bank");

    // グループ外アカウント
    const outsideAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "mf_outside",
        name: "Outside Account",
        type: "bank",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const outsideGroupId = "outside_group";
    await db
      .insert(schema.groups)
      .values({
        id: outsideGroupId,
        name: "Outside Group",
        isCurrent: false,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await db
      .insert(schema.groupAccounts)
      .values({
        groupId: outsideGroupId,
        accountId: outsideAccount.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // グループ外からグループ内への振替
    await db
      .insert(schema.transactions)
      .values({
        mfId: `tx_${Date.now()}`,
        date: "2025-04-15",
        accountId: outsideAccount.id,
        transferTargetAccountId: groupAccountId,
        amount: 50000,
        type: "transfer",
        description: "Outside to group transfer",
        isTransfer: true,
        isExcludedFromCalculation: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const condition = buildOutsideTransferCondition([groupAccountId]);
    const results = await db.select().from(schema.transactions).where(condition).all();

    expect(results).toHaveLength(1);
    expect(results[0].amount).toBe(50000);
  });
});

describe("buildGroupTransactionCondition", () => {
  it("グループ内の通常トランザクション＋グループ外からの振替を含める", async () => {
    const now = new Date().toISOString();
    const groupAccountId = await createTestAccount("Group Bank");

    // 通常の収入
    await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-15",
      amount: 100000,
      type: "income",
      category: "給与",
    });

    // グループ外アカウント
    const outsideAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "mf_outside2",
        name: "Outside Account",
        type: "bank",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const outsideGroupId = "outside_group2";
    await db
      .insert(schema.groups)
      .values({
        id: outsideGroupId,
        name: "Outside Group",
        isCurrent: false,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await db
      .insert(schema.groupAccounts)
      .values({
        groupId: outsideGroupId,
        accountId: outsideAccount.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // グループ外からグループ内への振替
    await db
      .insert(schema.transactions)
      .values({
        mfId: `tx_outside_${Date.now()}`,
        date: "2025-04-16",
        accountId: outsideAccount.id,
        transferTargetAccountId: groupAccountId,
        amount: 50000,
        type: "transfer",
        description: "Outside to group",
        isTransfer: true,
        isExcludedFromCalculation: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const condition = buildGroupTransactionCondition([groupAccountId], TEST_GROUP_ID);
    const results = await db.select().from(schema.transactions).where(condition).all();

    expect(results).toHaveLength(2);
  });
});

describe("buildRegularIncomeSum", () => {
  it("収入のみを合計する", async () => {
    const accountId = await createTestAccount("Bank A");

    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "income",
      category: "給与",
    });
    await createTransaction({
      accountId,
      date: "2025-04-16",
      amount: 50000,
      type: "income",
      category: "副業",
    });
    await createTransaction({
      accountId,
      date: "2025-04-17",
      amount: 30000,
      type: "expense",
      category: "食費",
    });

    const incomeSum = buildRegularIncomeSum();
    const result = await db.select({ total: incomeSum }).from(schema.transactions).get();

    expect(result?.total).toBe(150000);
  });

  it("収入がない場合は0を返す", async () => {
    const accountId = await createTestAccount("Bank A");

    await createTransaction({
      accountId,
      date: "2025-04-17",
      amount: 30000,
      type: "expense",
      category: "食費",
    });

    const incomeSum = buildRegularIncomeSum();
    const result = await db.select({ total: incomeSum }).from(schema.transactions).get();

    expect(result?.total).toBe(0);
  });
});

describe("buildExpenseSum", () => {
  it("通常の支出のみを合計する（振替は含めない）", async () => {
    const now = new Date().toISOString();
    const groupAccountId = await createTestAccount("Group Bank");

    // グループ外アカウント（別グループ所属）
    const outsideAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "mf_outside3",
        name: "Outside Account",
        type: "bank",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const outsideGroupId = "outside_group3";
    await db
      .insert(schema.groups)
      .values({
        id: outsideGroupId,
        name: "Outside Group",
        isCurrent: false,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await db
      .insert(schema.groupAccounts)
      .values({
        groupId: outsideGroupId,
        accountId: outsideAccount.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // 通常の支出
    await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-15",
      amount: 30000,
      type: "expense",
      category: "食費",
    });

    // グループ内からグループ外への振替（振替は支出に含まれない）
    await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-16",
      amount: 20000,
      type: "transfer",
      transferTargetAccountId: outsideAccount.id,
    });

    // 収入（支出には含まれない）
    await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-17",
      amount: 100000,
      type: "income",
      category: "給与",
    });

    const expenseSum = buildExpenseSum([groupAccountId]);
    const result = await db.select({ total: expenseSum }).from(schema.transactions).get();

    // 通常支出30000のみ（振替は含まない）
    expect(result?.total).toBe(30000);
  });

  it("支出がない場合は0を返す", async () => {
    const accountId = await createTestAccount("Bank A");

    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 100000,
      type: "income",
      category: "給与",
    });

    const expenseSum = buildExpenseSum([accountId]);
    const result = await db.select({ total: expenseSum }).from(schema.transactions).get();

    expect(result?.total).toBe(0);
  });
});

describe("getDeduplicatedTransferExpense", () => {
  it("振替先に対応する通常トランザクションがない場合は支出としてカウント", async () => {
    const groupAccountId = await createTestAccount("Group Bank");
    const externalAccountId = await createExternalAccount("External Bank");

    // グループ外→グループ内への振替（通常TXなし）
    await createTransaction({
      accountId: externalAccountId,
      date: "2025-04-15",
      amount: 5000,
      type: "transfer",
      transferTargetAccountId: groupAccountId,
    });

    const result = await getDeduplicatedTransferExpense(db, [groupAccountId], "2025-04");

    expect(result.get("2025-04")).toBe(5000);
  });

  it("振替先に対応する通常トランザクションがある場合は除外する（重複回避）", async () => {
    const groupAccountId = await createTestAccount("Group Bank");
    const externalAccountId = await createExternalAccount("External Bank");

    // グループ外→グループ内への振替
    await createTransaction({
      accountId: externalAccountId,
      date: "2025-04-15",
      amount: 10000,
      type: "transfer",
      transferTargetAccountId: groupAccountId,
    });

    // 振替先アカウントで同一日・同一金額の通常トランザクション（既にカウント済み）
    await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-15",
      amount: 10000,
      type: "expense",
      category: "総合振込",
    });

    const result = await getDeduplicatedTransferExpense(db, [groupAccountId], "2025-04");

    // 通常TXでカウント済みなので振替は除外される
    expect(result.get("2025-04")).toBeUndefined();
  });

  it("振替フラグ付きexpense明細は通常明細ミラーとして扱わない", async () => {
    const groupAccountId = await createTestAccount("Group Bank");
    const externalAccountId = await createExternalAccount("External Bank");
    await createTransaction({
      accountId: externalAccountId,
      date: "2025-04-15",
      amount: 10_000,
      type: "transfer",
      transferTargetAccountId: groupAccountId,
    });
    await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-15",
      amount: 10_000,
      type: "expense",
      isTransfer: true,
    });

    const result = await getDeduplicatedTransferExpense(db, [groupAccountId], "2025-04");
    expect(result.get("2025-04")).toBe(10_000);
  });

  it("重複する振替は1件のみカウント", async () => {
    const groupAccountId = await createTestAccount("Group Bank");
    const externalAccountId = await createExternalAccount("External Bank");

    // 同じ振替が2件記録されている
    await createTransaction({
      accountId: externalAccountId,
      date: "2025-04-15",
      amount: 5000,
      type: "transfer",
      transferTargetAccountId: groupAccountId,
    });

    await createTransaction({
      accountId: externalAccountId,
      date: "2025-04-15",
      amount: 5000,
      type: "transfer",
      transferTargetAccountId: groupAccountId,
    });

    const result = await getDeduplicatedTransferExpense(db, [groupAccountId], "2025-04");

    // 重複除外で1件のみ
    expect(result.get("2025-04")).toBe(5000);
  });

  it("複数月の振替を正しく集計する", async () => {
    const groupAccountId = await createTestAccount("Group Bank");
    const externalAccountId = await createExternalAccount("External Bank");

    // 1月の振替
    await createTransaction({
      accountId: externalAccountId,
      date: "2025-04-15",
      amount: 5000,
      type: "transfer",
      transferTargetAccountId: groupAccountId,
    });

    // 2月の振替
    await createTransaction({
      accountId: externalAccountId,
      date: "2025-05-15",
      amount: 8000,
      type: "transfer",
      transferTargetAccountId: groupAccountId,
    });

    const result = await getDeduplicatedTransferExpense(db, [groupAccountId]);

    expect(result.get("2025-04")).toBe(5000);
    expect(result.get("2025-05")).toBe(8000);
  });

  it("グループ内→グループ外への振替は含まれない", async () => {
    const groupAccountId = await createTestAccount("Group Bank");
    const externalAccountId = await createExternalAccount("External Bank");

    // グループ内→グループ外への振替（これは収入扱い）
    await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-15",
      amount: 5000,
      type: "transfer",
      transferTargetAccountId: externalAccountId,
    });

    const result = await getDeduplicatedTransferExpense(db, [groupAccountId], "2025-04");

    // グループ外→グループ内の振替ではないのでカウントされない
    expect(result.get("2025-04")).toBeUndefined();
  });
});

describe("グループ選択なしの未登録口座・解約済み口座", () => {
  async function createClosedAccount(name: string): Promise<number> {
    const now = new Date().toISOString();
    const account = await db
      .insert(schema.accounts)
      .values({
        mfId: `mf_closed_${name}`,
        name,
        type: "bank",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    return account.id;
  }

  async function getTotals(groupId: string) {
    const summaries = await getMonthlySummaries({ groupId }, db);
    const byMonth = await getMonthlySummaryByMonth("2025-04", groupId, db);
    const yearToDate = await getYearToDateSummary({ year: 2025, groupId }, db);
    const categories = await getMonthlyCategoryTotals("2025-04", groupId, db);
    return {
      oldestMonth: summaries.at(-1)?.month,
      availableFrom: (await getAvailableMonths(groupId, db)).at(-1)?.month,
      monthly: [byMonth?.totalIncome, byMonth?.totalExpense],
      fromSummaries: summaries
        .filter(({ month }) => month === "2025-04")
        .map(({ totalIncome, totalExpense }) => [totalIncome, totalExpense])[0],
      yearly: [yearToDate.totalIncome, yearToDate.totalExpense],
      categories: categories
        .map(({ category, type, totalAmount }) => `${type}:${category}:${totalAmount}`)
        .sort(),
    };
  }

  async function listAmounts(groupId: string) {
    const byMonth = await getTransactionsByMonth("2025-04", groupId, db);
    const all = await getTransactions({ groupId }, db);
    expect(all.map(({ id }) => id)).toEqual(byMonth.map(({ id }) => id));
    return byMonth.map(({ amount, type }) => `${type}:${amount}`).sort();
  }

  it("口座がNULLの収入・支出を、登録口座がなくても一覧と収支に含める", async () => {
    await createTransaction({
      accountId: null,
      date: "2025-04-01",
      amount: 1_000,
      type: "income",
      category: "Income A",
    });
    await createTransaction({
      accountId: null,
      date: "2025-04-02",
      amount: 200,
      type: "expense",
      category: "Expense A",
    });
    await createTransaction({
      accountId: null,
      date: "2025-04-03",
      amount: 30,
      type: "expense",
      category: "Excluded A",
      isExcludedFromCalculation: true,
    });
    await createTransaction({
      accountId: null,
      date: "2025-04-04",
      amount: 4,
      type: "transfer",
    });

    expect(await getTotals(GROUP_NONE_ID)).toEqual({
      oldestMonth: "2025-04",
      availableFrom: "2025-04",
      monthly: [1_000, 200],
      fromSummaries: [1_000, 200],
      yearly: [1_000, 200],
      categories: ["expense:Expense A:200", "income:Income A:1000"],
    });
    expect(await listAmounts(GROUP_NONE_ID)).toEqual(["expense:200", "expense:30", "income:1000"]);
  });

  it("解約済み口座の通常明細を含め、口座間の振替は対の有無によらず数えない", async () => {
    const registered = await createExternalAccount("Bank A");
    const closed = await createClosedAccount("Bank B");
    // normal transaction only
    await createTransaction({
      accountId: closed,
      date: "2025-04-01",
      amount: 1_000,
      type: "expense",
      category: "Expense A",
    });
    // transfers only
    await createTransaction({
      accountId: registered,
      date: "2025-04-02",
      amount: 200,
      type: "transfer",
      transferTargetAccountId: closed,
    });
    await createTransaction({
      accountId: closed,
      date: "2025-04-03",
      amount: 30,
      type: "transfer",
      transferTargetAccountId: registered,
    });
    // a transfer mirrored by a normal transaction on the closed account
    await createTransaction({
      accountId: registered,
      date: "2025-04-04",
      amount: 4,
      type: "transfer",
      transferTargetAccountId: closed,
    });
    await createTransaction({
      accountId: closed,
      date: "2025-04-04",
      amount: 4,
      type: "income",
      category: "Income A",
    });

    expect(await getTotals(GROUP_NONE_ID)).toMatchObject({
      monthly: [4, 1_000],
      fromSummaries: [4, 1_000],
      yearly: [4, 1_000],
      categories: ["expense:Expense A:1000", "income:Income A:4"],
    });
    expect(await listAmounts(GROUP_NONE_ID)).toEqual([
      "expense:1000",
      "income:4",
      "transfer:200",
      "transfer:30",
      "transfer:4",
    ]);
  });

  it("残高予測と口座別一覧は登録口座だけを対象にする", async () => {
    const registered = await createExternalAccount("Bank A");
    const closed = await createClosedAccount("Bank B");
    await createTransaction({
      accountId: registered,
      date: "2025-04-01",
      amount: 200,
      type: "transfer",
      transferTargetAccountId: closed,
    });
    await createTransaction({ accountId: closed, date: "2025-04-02", amount: 30, type: "expense" });
    await createTransaction({ accountId: null, date: "2025-04-03", amount: 4, type: "expense" });

    const forForecast = await getTransactions(
      { groupId: GROUP_NONE_ID, includeTransferTargetAccounts: true },
      db,
    );
    expect(forForecast.map(({ amount }) => amount)).toEqual([200]);
    expect(await getTransactionsByAccountId(closed, GROUP_NONE_ID, db)).toEqual([]);
  });

  it("他のグループにはNULLの明細を含めず、解約済み口座への振替は収入のままにする", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId: null,
      date: "2025-04-01",
      amount: 1_000,
      type: "expense",
      category: "Expense A",
    });
    await createTransaction({
      accountId,
      date: "2025-04-02",
      amount: 200,
      type: "transfer",
      transferTargetAccountId: await createClosedAccount("Bank B"),
    });

    expect(await getTotals(TEST_GROUP_ID)).toMatchObject({
      monthly: [200, 0],
      yearly: [200, 0],
      categories: ["income:収入:200"],
    });
    expect(await listAmounts(TEST_GROUP_ID)).toEqual(["income:200"]);
  });
});
