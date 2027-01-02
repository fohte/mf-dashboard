import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { schema } from "../index";
import {
  createTestDb,
  resetTestDb,
  closeTestDb,
  createTestGroupCashFlowPeriod,
} from "../test-helpers";
import {
  getTransactions,
  getTransactionsByMonth,
  getTransactionsByAccountId,
  getTransactionYears,
} from "./transaction";

type Db = Awaited<ReturnType<typeof createTestDb>>;
let db: Db;

const TEST_GROUP_ID = "test_group_001";

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(() => {
  closeTestDb(db);
});

beforeEach(async () => {
  await resetTestDb(db);
  // Setup test group
  const now = new Date().toISOString();
  await db
    .insert(schema.groups)
    .values({
      id: TEST_GROUP_ID,
      name: "Test Group",
      isCurrent: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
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

async function createTransaction(data: {
  accountId: number;
  date: string;
  amount: number;
  type: "income" | "expense" | "transfer";
  category?: string;
  transferTargetAccountId?: number;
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
      subCategory: null,
      description: "Test transaction",
      amount: data.amount,
      type: data.type,
      isTransfer: data.type === "transfer",
      isExcludedFromCalculation: data.type === "transfer",
      transferTargetAccountId: data.transferTargetAccountId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return mfId;
}

describe("getTransactions", () => {
  it("取得済み日付は保存済み表示に置き換え、同じ暦月の未取得日付は従来どおり返す", async () => {
    const groupAccountId = await createTestAccount("Bank A");
    const timestamp = new Date().toISOString();
    const outsideAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "mf_outside_account",
        name: "Bank B",
        type: "bank",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .returning()
      .get();

    const displayedTransferId = await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-15",
      amount: 10_000,
      type: "transfer",
      transferTargetAccountId: outsideAccount.id,
    });
    const hiddenCapturedId = await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-16",
      amount: 2_000,
      type: "expense",
      category: "Raw category",
    });
    const uncoveredId = await createTransaction({
      accountId: groupAccountId,
      date: "2025-04-10",
      amount: 3_000,
      type: "expense",
      category: "Uncovered category",
    });
    const outsideDisplayedId = `tx_outside_${Date.now()}`;
    await db.insert(schema.transactions).values({
      mfId: outsideDisplayedId,
      date: "2025-04-17",
      accountId: outsideAccount.id,
      category: "Raw outside category",
      description: "Outside account transaction",
      amount: 4_000,
      type: "expense",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-04",
      periodStart: "2025-04-14",
      periodEnd: "2025-04-20",
      items: [
        {
          mfId: displayedTransferId,
          type: "expense",
          category: "Displayed category",
          subCategory: "Displayed subcategory",
        },
        {
          mfId: outsideDisplayedId,
          type: "expense",
          category: "Outside displayed category",
          subCategory: "Outside displayed subcategory",
        },
      ],
    });

    const allTransactions = await getTransactions(undefined, db);
    expect(allTransactions.map(({ mfId }) => mfId).sort()).toEqual(
      [displayedTransferId, outsideDisplayedId, uncoveredId].sort(),
    );
    expect(allTransactions.find(({ mfId }) => mfId === displayedTransferId)).toMatchObject({
      type: "expense",
      category: "Displayed category",
      subCategory: "Displayed subcategory",
      isTransfer: false,
      isExcludedFromCalculation: false,
    });
    expect(allTransactions.some(({ mfId }) => mfId === hiddenCapturedId)).toBe(false);

    const monthlyTransactions = await getTransactionsByMonth("2025-04", undefined, db);
    expect(monthlyTransactions.map(({ mfId }) => mfId).sort()).toEqual(
      [displayedTransferId, outsideDisplayedId, uncoveredId].sort(),
    );

    const accountTransactions = await getTransactionsByAccountId(groupAccountId, undefined, db);
    expect(accountTransactions.map(({ mfId }) => mfId).sort()).toEqual(
      [displayedTransferId, uncoveredId].sort(),
    );

    const forecastTransactions = await getTransactions({ includeTransferTargetAccounts: true }, db);
    expect(forecastTransactions.find(({ mfId }) => mfId === displayedTransferId)).toMatchObject({
      type: "income",
      category: "収入",
    });
  });

  it("取得済み表示と未取得明細を合わせてlimitとstartDateを適用する", async () => {
    const accountId = await createTestAccount("Bank A");
    const olderDisplayedId = await createTransaction({
      accountId,
      date: "2025-04-10",
      amount: 1_000,
      type: "expense",
    });
    const newerDisplayedId = await createTransaction({
      accountId,
      date: "2025-04-12",
      amount: 2_000,
      type: "expense",
    });
    await createTransaction({
      accountId,
      date: "2025-04-09",
      amount: 3_000,
      type: "expense",
    });
    const newerUncoveredId = await createTransaction({
      accountId,
      date: "2025-04-13",
      amount: 4_000,
      type: "expense",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-04",
      periodStart: "2025-04-10",
      periodEnd: "2025-04-12",
      items: [
        { mfId: olderDisplayedId, type: "expense" },
        { mfId: newerDisplayedId, type: "expense" },
      ],
    });

    await expect(getTransactions({ limit: 2 }, db)).resolves.toMatchObject([
      { mfId: newerUncoveredId, date: "2025-04-13" },
      { mfId: newerDisplayedId, date: "2025-04-12" },
    ]);
    await expect(getTransactions({ startDate: "2025-04-11" }, db)).resolves.toMatchObject([
      { mfId: newerUncoveredId, date: "2025-04-13" },
      { mfId: newerDisplayedId, date: "2025-04-12" },
    ]);
  });

  it("保存期間の開始日と終了日の表示明細を一覧に含める", async () => {
    const accountId = await createTestAccount("Bank A");
    const startTransactionId = await createTransaction({
      accountId,
      date: "2025-04-10",
      amount: 1_000,
      type: "expense",
    });
    await createTransaction({
      accountId,
      date: "2025-04-11",
      amount: 2_000,
      type: "expense",
    });
    const endTransactionId = await createTransaction({
      accountId,
      date: "2025-04-12",
      amount: 3_000,
      type: "expense",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-04",
      periodStart: "2025-04-10",
      periodEnd: "2025-04-12",
      items: [
        { mfId: startTransactionId, type: "expense" },
        { mfId: endTransactionId, type: "expense" },
      ],
    });

    const allTransactions = await getTransactions(undefined, db);
    const monthlyTransactions = await getTransactionsByMonth("2025-04", undefined, db);

    expect(allTransactions.map(({ mfId }) => mfId).sort()).toEqual(
      [startTransactionId, endTransactionId].sort(),
    );
    expect(monthlyTransactions.map(({ mfId }) => mfId).sort()).toEqual(
      [startTransactionId, endTransactionId].sort(),
    );
  });

  it("同じ支出が複数口座にあっても保存済み表示の明細だけを返す", async () => {
    const displayedAccountId = await createTestAccount("Bank A");
    const hiddenAccountId = await createTestAccount("Bank B");
    const displayedTransactionId = await createTransaction({
      accountId: displayedAccountId,
      date: "2025-04-15",
      amount: 4_000,
      type: "expense",
      category: "Category A",
    });
    await createTransaction({
      accountId: hiddenAccountId,
      date: "2025-04-15",
      amount: 4_000,
      type: "expense",
      category: "Category A",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-04",
      periodStart: "2025-04-15",
      periodEnd: "2025-04-15",
      items: [{ mfId: displayedTransactionId, type: "expense", category: "Category A" }],
    });

    const allTransactions = await getTransactions(undefined, db);
    const monthlyTransactions = await getTransactionsByMonth("2025-04", undefined, db);
    const displayedAccountTransactions = await getTransactionsByAccountId(
      displayedAccountId,
      undefined,
      db,
    );
    const hiddenAccountTransactions = await getTransactionsByAccountId(
      hiddenAccountId,
      undefined,
      db,
    );

    expect(allTransactions.map(({ mfId }) => mfId)).toEqual([displayedTransactionId]);
    expect(monthlyTransactions.map(({ mfId }) => mfId)).toEqual([displayedTransactionId]);
    expect(displayedAccountTransactions.map(({ mfId }) => mfId)).toEqual([displayedTransactionId]);
    expect(hiddenAccountTransactions).toEqual([]);
  });

  it("重なる保存期間では新しい期間の表示を1件だけ返す", async () => {
    const accountId = await createTestAccount("Bank A");
    const transactionId = await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 2_000,
      type: "expense",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-03",
      periodStart: "2025-04-01",
      periodEnd: "2025-04-30",
      items: [{ mfId: transactionId, type: "expense", category: "Older view" }],
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-04",
      periodStart: "2025-04-10",
      periodEnd: "2025-04-20",
      items: [{ mfId: transactionId, type: "income", category: "Newer view" }],
    });

    await expect(getTransactionsByMonth("2025-04", undefined, db)).resolves.toMatchObject([
      { mfId: transactionId, type: "income", category: "Newer view" },
    ]);
  });

  it("取得済みの明細が0件の期間では元のグループ口座明細を表示しない", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 3_000,
      type: "expense",
      category: "Hidden category",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2025-04",
      periodStart: "2025-04-01",
      periodEnd: "2025-04-30",
      items: [],
    });

    await expect(getTransactionsByMonth("2025-04", undefined, db)).resolves.toEqual([]);
  });

  it("トランザクション一覧を返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 3000,
      type: "expense",
      category: "食費",
    });
    await createTransaction({
      accountId,
      date: "2025-04-14",
      amount: 500000,
      type: "income",
      category: "給与",
    });

    const result = await getTransactions(undefined, db);

    expect(result).toHaveLength(2);
    expect(result[0].date).toBe("2025-04-15");
    expect(result[1].date).toBe("2025-04-14");
  });

  it("limitを指定した場合は件数が制限される", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({ accountId, date: "2025-04-15", amount: 1000, type: "expense" });
    await createTransaction({ accountId, date: "2025-04-14", amount: 2000, type: "expense" });

    const result = await getTransactions({ limit: 1 }, db);

    expect(result).toHaveLength(1);
  });

  it("startDateを指定した場合は対象日以降に制限される", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({ accountId, date: "2025-04-15", amount: 1000, type: "expense" });
    await createTransaction({ accountId, date: "2025-03-31", amount: 2000, type: "expense" });

    const result = await getTransactions({ startDate: "2025-04-01" }, db);

    expect(result).toHaveLength(1);
    expect(result[0].date).toBe("2025-04-15");
  });

  it("指定時は振替先だけがグループ内の取引も返す", async () => {
    const bankAccountId = await createTestAccount("Bank A");
    const now = new Date().toISOString();
    const externalAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "external-card",
        name: "Card A",
        type: "card",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    await createTransaction({
      accountId: externalAccount.id,
      transferTargetAccountId: bankAccountId,
      date: "2025-04-15",
      amount: 30_000,
      type: "transfer",
    });

    await expect(getTransactions(undefined, db)).resolves.toEqual([]);
    const result = await getTransactions({ includeTransferTargetAccounts: true }, db);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      accountId: externalAccount.id,
      transferTargetAccountId: bankAccountId,
      type: "transfer",
    });
  });

  it("グループがない場合は空配列を返す", async () => {
    await resetTestDb(db);
    expect(await getTransactions(undefined, db)).toEqual([]);
  });
});

describe("getTransactions の期間指定", () => {
  it("startDate と endDate の両端を含めて返す", async () => {
    const accountId = await createTestAccount("Bank A");
    for (const date of ["2024-12-31", "2025-01-01", "2025-12-31", "2026-01-01"]) {
      await createTransaction({ accountId, date, amount: 1_000, type: "expense" });
    }

    const result = await getTransactions({ startDate: "2025-01-01", endDate: "2025-12-31" }, db);

    expect(result.map(({ date }) => date)).toEqual(["2025-12-31", "2025-01-01"]);
  });

  it("隣り合う保存済み期間と重なる期間をまとめ、間が空いた日は未取得明細を返す", async () => {
    const accountId = await createTestAccount("Bank A");
    const dates = ["2025-01-31", "2025-02-01", "2025-02-20", "2025-03-01", "2025-03-02"];
    for (const date of dates) {
      await createTransaction({ accountId, date, amount: 1_000, type: "expense" });
    }
    const periods = [
      ["2025-01", "2025-01-01", "2025-01-31"],
      ["2025-02", "2025-02-01", "2025-02-15"],
      ["2025-03", "2025-02-10", "2025-02-19"],
      ["2025-04", "2025-03-02", "2025-03-31"],
    ];
    for (const [month, periodStart, periodEnd] of periods) {
      await createTestGroupCashFlowPeriod(db, {
        groupId: TEST_GROUP_ID,
        month,
        periodStart,
        periodEnd,
        items: [],
      });
    }

    const result = await getTransactions(undefined, db);

    expect(result.map(({ date }) => date)).toEqual(["2025-03-01", "2025-02-20"]);
  });
});

describe("getTransactionYears", () => {
  it("グループの口座の明細と保存済み表示がある年を新しい順に返す", async () => {
    const accountId = await createTestAccount("Bank A");
    const now = new Date().toISOString();
    const outsideAccount = await db
      .insert(schema.accounts)
      .values({ mfId: "mf_outside", name: "Bank B", type: "bank", createdAt: now, updatedAt: now })
      .returning()
      .get();
    await createTransaction({ accountId, date: "2023-05-01", amount: 1_000, type: "expense" });
    await createTransaction({ accountId, date: "2025-05-01", amount: 1_000, type: "expense" });
    await createTransaction({
      accountId: outsideAccount.id,
      date: "2022-05-01",
      amount: 1_000,
      type: "expense",
    });
    const savedId = await createTransaction({
      accountId: outsideAccount.id,
      date: "2024-05-01",
      amount: 1_000,
      type: "expense",
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: TEST_GROUP_ID,
      month: "2024-05",
      periodStart: "2024-05-01",
      periodEnd: "2024-05-31",
      items: [{ mfId: savedId, type: "expense" }],
    });

    await expect(getTransactionYears(undefined, db)).resolves.toEqual(["2025", "2024", "2023"]);
  });
});

describe("getTransactionsByMonth", () => {
  it("指定月のトランザクションを返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({
      accountId,
      date: "2025-04-15",
      amount: 3000,
      type: "expense",
      category: "食費",
    });
    await createTransaction({
      accountId,
      date: "2025-05-01",
      amount: 5000,
      type: "expense",
      category: "交通費",
    });

    const result = await getTransactionsByMonth("2025-04", undefined, db);

    expect(result).toHaveLength(1);
    expect(result[0].date).toBe("2025-04-15");
  });

  it("該当月にデータがない場合は空配列を返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({ accountId, date: "2025-04-15", amount: 3000, type: "expense" });

    expect(await getTransactionsByMonth("2099-01", undefined, db)).toEqual([]);
  });

  describe("振替トランザクションの収入変換", () => {
    it("グループ外アカウントからの振替は収入として扱われる", async () => {
      const accountId = await createTestAccount("Bank A");
      const now = new Date().toISOString();
      const externalAccount = await db
        .insert(schema.accounts)
        .values({
          mfId: "external",
          name: "External Account",
          type: "bank",
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();

      await createTransaction({
        accountId,
        date: "2025-04-15",
        amount: 100000,
        type: "transfer",
        transferTargetAccountId: externalAccount.id,
      });

      const result = await getTransactionsByMonth("2025-04", undefined, db);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe("income");
      expect(result[0].category).toBe("収入");
      expect(result[0].subCategory).toBe("振替入金");
    });

    it("グループ内アカウント間の振替はそのまま振替として返される", async () => {
      const accountId1 = await createTestAccount("Bank A");
      const accountId2 = await createTestAccount("Bank B");

      await createTransaction({
        accountId: accountId1,
        date: "2025-04-15",
        amount: 50000,
        type: "transfer",
        transferTargetAccountId: accountId2,
      });

      const result = await getTransactionsByMonth("2025-04", undefined, db);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe("transfer");
    });
  });
});

describe("getTransactionsByAccountId", () => {
  it("現在のグループに所属するアカウントのトランザクションを取得できる", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({ accountId, date: "2025-04-15", amount: 3000, type: "expense" });

    const result = await getTransactionsByAccountId(accountId, undefined, db);

    expect(result).toHaveLength(1);
  });

  it("他のグループのアカウントは空配列を返す", async () => {
    const accountId = await createTestAccount("Bank A");
    await createTransaction({ accountId, date: "2025-04-15", amount: 3000, type: "expense" });

    expect(await getTransactionsByAccountId(9999, undefined, db)).toEqual([]);
  });
});
