import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { schema } from "../index";
import {
  closeTestDb,
  createTestDb,
  createTestGroupCashFlowPeriod,
  resetTestDb,
} from "../test-helpers";
import {
  describeDatabaseSchema,
  executeReadOnlyQuery,
  normalizeReadOnlySql,
} from "./read-only-query";
import { getMonthlySummaryByMonth } from "./summary";

type Db = Awaited<ReturnType<typeof createTestDb>>;
let db: Db;
let databasePath: string;
let temporaryDirectory: string;

beforeAll(async () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), "mf-dashboard-read-only-query-"));
  databasePath = join(temporaryDirectory, "test.db");
  db = await createTestDb(`file:${databasePath}`);
});

afterAll(() => {
  closeTestDb(db);
  rmSync(temporaryDirectory, { recursive: true });
});

beforeEach(async () => {
  await resetTestDb(db);
  const now = new Date().toISOString();
  await db.insert(schema.groups).values({
    id: "0",
    name: "No Group",
    isCurrent: false,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.groups).values({
    id: "group-a",
    name: "Group A",
    isCurrent: true,
    createdAt: now,
    updatedAt: now,
  });
  const account = await db
    .insert(schema.accounts)
    .values({
      mfId: "account-a",
      name: "Card A",
      type: "card",
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  await db.insert(schema.groupAccounts).values({
    groupId: "group-a",
    accountId: account.id,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.transactions).values({
    mfId: "transaction-a",
    date: "2026-07-10",
    accountId: account.id,
    category: "食費",
    subCategory: "外食",
    description: "店舗 A",
    amount: 3_000,
    type: "expense",
    createdAt: now,
    updatedAt: now,
  });

  await db.insert(schema.groups).values({
    id: "group-b",
    name: "Group B",
    isCurrent: false,
    createdAt: now,
    updatedAt: now,
  });
  const otherAccount = await db
    .insert(schema.accounts)
    .values({
      mfId: "account-b",
      name: "Card B",
      type: "card",
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  await db.insert(schema.groupAccounts).values({
    groupId: "group-b",
    accountId: otherAccount.id,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.transactions).values({
    mfId: "transaction-b",
    date: "2026-07-11",
    accountId: otherAccount.id,
    category: "交通費",
    subCategory: "鉄道",
    description: "店舗 B",
    amount: 5_000,
    type: "expense",
    createdAt: now,
    updatedAt: now,
  });
});

describe("executeReadOnlyQuery", () => {
  it("overlapping saved periods expose one transaction using the latest view", async () => {
    await createTestGroupCashFlowPeriod(db, {
      groupId: "group-a",
      month: "2026-06",
      periodStart: "2026-07-01",
      periodEnd: "2026-07-20",
      items: [{ mfId: "transaction-a", type: "expense", category: "Older view" }],
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: "group-a",
      month: "2026-07",
      periodStart: "2026-07-05",
      periodEnd: "2026-07-15",
      items: [{ mfId: "transaction-a", type: "income", category: "Newer view" }],
    });

    const result = await executeReadOnlyQuery(
      db,
      "SELECT type, category FROM transactions WHERE date = '2026-07-10'",
      "group-a",
      databasePath,
    );

    expect(result.rows).toEqual([{ type: "income", category: "Newer view" }]);
  });

  it("sandbox SQL counts a transfer mirror once and keeps transfer-only expenses", async () => {
    const accounts = await db.query.accounts.findMany();
    const groupAccount = accounts.find(({ mfId }) => mfId === "account-a");
    const outsideAccount = accounts.find(({ mfId }) => mfId === "account-b");
    if (!groupAccount || !outsideAccount) throw new Error("Test accounts were not created.");
    const now = new Date().toISOString();
    await db.insert(schema.transactions).values([
      {
        mfId: "expense-mirror-transfer",
        date: "2026-08-10",
        accountId: outsideAccount.id,
        transferTargetAccountId: groupAccount.id,
        description: "Mirrored transfer",
        amount: 3_000,
        type: "transfer",
        isTransfer: true,
        isExcludedFromCalculation: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "expense-mirror-normal",
        date: "2026-08-10",
        accountId: groupAccount.id,
        description: "Mirrored normal expense",
        amount: 3_000,
        type: "expense",
        isTransfer: false,
        isExcludedFromCalculation: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "transfer-only",
        date: "2026-08-12",
        accountId: outsideAccount.id,
        transferTargetAccountId: groupAccount.id,
        description: "Transfer only item",
        amount: 1_200,
        type: "transfer",
        isTransfer: true,
        isExcludedFromCalculation: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const transferRows = await executeReadOnlyQuery(
      db,
      `SELECT description, is_internal_transfer, transfer_counterparty_key
       FROM transactions
       WHERE type = 'transfer'
       ORDER BY date`,
      "group-a",
      databasePath,
    );
    expect(transferRows.rows).toEqual([
      {
        description: "Mirrored transfer",
        is_internal_transfer: 0,
        transfer_counterparty_key: expect.stringMatching(/^external:\d+$/),
      },
      {
        description: "Transfer only item",
        is_internal_transfer: 0,
        transfer_counterparty_key: expect.stringMatching(/^external:\d+$/),
      },
    ]);
    const query = await executeReadOnlyQuery(
      db,
      `WITH transfer_rows AS (
         SELECT t.date, t.amount, t.account_id, t.transfer_target_account_id,
                t.transfer_counterparty_key,
                ROW_NUMBER() OVER (
                  PARTITION BY t.date, ABS(t.amount), t.transfer_target_account_id,
                               t.transfer_counterparty_key
                  ORDER BY t.id
                ) AS movement_rank
         FROM transactions t
         WHERE t.type = 'transfer'
           AND t.is_internal_transfer = 0
           AND t.transfer_target_account_id IN (
             SELECT account_id FROM group_accounts WHERE group_id = 'group-a'
           )
           AND NOT EXISTS (
             SELECT 1 FROM transactions normal
             WHERE normal.account_id = t.transfer_target_account_id
               AND normal.date = t.date
               AND ABS(normal.amount) = ABS(t.amount)
               AND normal.type IN ('income', 'expense')
               AND normal.is_transfer = 0
           )
       )
       SELECT SUM(CASE WHEN type = 'expense' AND is_transfer = 0
                    AND is_excluded_from_calculation = 0 AND is_internal_transfer = 0
             THEN amount ELSE 0 END)
           + COALESCE((
             SELECT SUM(amount) FROM transfer_rows
             WHERE movement_rank = 1 AND substr(date, 1, 7) = '2026-08'
           ), 0) AS total_expense
       FROM transactions
       WHERE substr(date, 1, 7) = '2026-08'`,
      "group-a",
      databasePath,
    );
    const monthlySummary = await getMonthlySummaryByMonth("2026-08", "group-a", db);
    expect(query.rows).toEqual([{ total_expense: monthlySummary?.totalExpense }]);
    expect(monthlySummary).toMatchObject({ totalIncome: 0, totalExpense: 4_200 });
  });

  it("only includes the displayed row when two accounts have matching expenses", async () => {
    const outsideAccount = await db.query.accounts.findFirst({
      where: eq(schema.accounts.mfId, "account-b"),
    });
    if (!outsideAccount) throw new Error("Test account was not created.");
    const now = new Date().toISOString();
    await db.insert(schema.groupAccounts).values({
      groupId: "group-a",
      accountId: outsideAccount.id,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.transactions).values({
      mfId: "hidden-matching-expense",
      date: "2026-07-10",
      accountId: outsideAccount.id,
      category: "Other category",
      description: "Hidden matching expense",
      amount: 3_000,
      type: "expense",
      createdAt: now,
      updatedAt: now,
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: "group-a",
      month: "2026-07",
      periodStart: "2026-07-10",
      periodEnd: "2026-07-31",
      items: [{ mfId: "transaction-a", type: "expense", category: "Displayed category" }],
    });

    const listed = await executeReadOnlyQuery(
      db,
      "SELECT description, category FROM transactions WHERE date = '2026-07-10'",
      "group-a",
      databasePath,
    );
    expect(listed.rows).toEqual([{ description: "店舗 A", category: "Displayed category" }]);

    const monthlyTotal = await executeReadOnlyQuery(
      db,
      `SELECT SUM(CASE WHEN type = 'expense' AND is_transfer = 0
                         AND is_excluded_from_calculation = 0 AND is_internal_transfer = 0
                       THEN amount ELSE 0 END) AS total_expense
       FROM transactions
       WHERE substr(date, 1, 7) = '2026-07'`,
      "group-a",
      databasePath,
    );
    const monthlySummary = await getMonthlySummaryByMonth("2026-07", "group-a", db);
    expect(monthlyTotal.rows).toEqual([{ total_expense: 3_000 }]);
    expect(monthlySummary?.totalExpense).toBe(3_000);
  });

  it("includes saved-view rows on both period boundaries", async () => {
    const accounts = await db.query.accounts.findMany();
    const groupAccount = accounts.find(({ mfId }) => mfId === "account-a");
    const outsideAccount = accounts.find(({ mfId }) => mfId === "account-b");
    if (!groupAccount || !outsideAccount) throw new Error("Test accounts were not created.");
    const now = new Date().toISOString();
    await db.insert(schema.transactions).values([
      {
        mfId: "period-start-item",
        date: "2026-07-01",
        accountId: groupAccount.id,
        description: "Period start item",
        amount: 700,
        type: "expense",
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "period-end-item",
        date: "2026-07-31",
        accountId: outsideAccount.id,
        description: "Period end item",
        amount: 900,
        type: "income",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await createTestGroupCashFlowPeriod(db, {
      groupId: "group-a",
      month: "2026-07",
      periodStart: "2026-07-01",
      periodEnd: "2026-07-31",
      items: [
        { mfId: "period-start-item", type: "expense", category: "Boundary expense" },
        { mfId: "period-end-item", type: "income", category: "Boundary income" },
      ],
    });

    const result = await executeReadOnlyQuery(
      db,
      `SELECT date, description, type, category
       FROM transactions
       WHERE date IN ('2026-07-01', '2026-07-31')
       ORDER BY date`,
      "group-a",
      databasePath,
    );
    expect(result.rows).toEqual([
      {
        date: "2026-07-01",
        description: "Period start item",
        type: "expense",
        category: "Boundary expense",
      },
      {
        date: "2026-07-31",
        description: "Period end item",
        type: "income",
        category: "Boundary income",
      },
    ]);
  });

  it("saved group views project captured rows and month totals match the summary query", async () => {
    const now = new Date().toISOString();
    const groupAccount = await db.query.accounts.findFirst({
      where: eq(schema.accounts.mfId, "account-a"),
    });
    const outsideAccount = await db.query.accounts.findFirst({
      where: eq(schema.accounts.mfId, "account-b"),
    });
    if (!groupAccount || !outsideAccount) throw new Error("Test accounts were not created.");

    await db.insert(schema.transactions).values([
      {
        mfId: "transaction-hidden",
        date: "2026-07-11",
        accountId: groupAccount.id,
        category: "Hidden category",
        description: "Hidden item",
        amount: 9_000,
        type: "expense",
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "transaction-outside-view",
        date: "2026-07-12",
        accountId: outsideAccount.id,
        category: "Raw outside category",
        description: "Outside displayed item",
        amount: 2_000,
        type: "expense",
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "transaction-displayed-transfer",
        date: "2026-07-11",
        accountId: groupAccount.id,
        category: "Raw category",
        description: "Displayed transfer",
        amount: 1_500,
        type: "expense",
        transferTargetAccountId: outsideAccount.id,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "transaction-uncovered",
        date: "2026-07-08",
        accountId: groupAccount.id,
        category: "Uncovered category",
        description: "Uncovered item",
        amount: 500,
        type: "expense",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await createTestGroupCashFlowPeriod(db, {
      groupId: "group-a",
      month: "2026-07",
      periodStart: "2026-07-09",
      periodEnd: "2026-07-12",
      items: [
        {
          mfId: "transaction-a",
          type: "income",
          category: "Displayed income category",
          subCategory: "Displayed income subcategory",
        },
        {
          mfId: "transaction-outside-view",
          type: "expense",
          category: "Displayed expense category",
          subCategory: "Displayed expense subcategory",
        },
        {
          mfId: "transaction-displayed-transfer",
          type: "transfer",
          isTransfer: true,
        },
      ],
    });

    const rows = await executeReadOnlyQuery(
      db,
      `SELECT description, type, category, sub_category, amount, is_transfer,
              is_excluded_from_calculation, is_internal_transfer
       FROM transactions
       ORDER BY date, description`,
      "group-a",
      databasePath,
    );
    expect(rows.rows).toEqual([
      {
        description: "Uncovered item",
        type: "expense",
        category: "Uncovered category",
        sub_category: null,
        amount: 500,
        is_transfer: 0,
        is_excluded_from_calculation: 0,
        is_internal_transfer: 0,
      },
      {
        description: "店舗 A",
        type: "income",
        category: "Displayed income category",
        sub_category: "Displayed income subcategory",
        amount: 3_000,
        is_transfer: 0,
        is_excluded_from_calculation: 0,
        is_internal_transfer: 0,
      },
      {
        description: "Displayed transfer",
        type: "transfer",
        category: null,
        sub_category: null,
        amount: 1_500,
        is_transfer: 1,
        is_excluded_from_calculation: 0,
        is_internal_transfer: 1,
      },
      {
        description: "Outside displayed item",
        type: "expense",
        category: "Displayed expense category",
        sub_category: "Displayed expense subcategory",
        amount: 2_000,
        is_transfer: 0,
        is_excluded_from_calculation: 0,
        is_internal_transfer: 0,
      },
    ]);
    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT transfer_counterparty_key FROM transactions WHERE description = 'Displayed transfer'",
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ transfer_counterparty_key: expect.stringMatching(/^external:\d+$/) }],
    });

    const summaryQuery = await executeReadOnlyQuery(
      db,
      `SELECT
         SUM(CASE WHEN type = 'income' AND is_transfer = 0
                    AND is_excluded_from_calculation = 0 AND is_internal_transfer = 0
             THEN amount ELSE 0 END) AS total_income,
         SUM(CASE WHEN type = 'expense' AND is_transfer = 0
                    AND is_excluded_from_calculation = 0 AND is_internal_transfer = 0
             THEN amount ELSE 0 END) AS total_expense
       FROM transactions
       WHERE substr(date, 1, 7) = '2026-07'`,
      "group-a",
      databasePath,
    );
    const monthlySummary = await getMonthlySummaryByMonth("2026-07", "group-a", db);
    expect(summaryQuery.rows).toEqual([
      {
        total_income: monthlySummary?.totalIncome,
        total_expense: monthlySummary?.totalExpense,
      },
    ]);
    expect(monthlySummary).toMatchObject({ totalIncome: 3_000, totalExpense: 2_500 });
  });

  it("schema explanation documents captured views and pre-scoped transactions", () => {
    const description = describeDatabaseSchema();
    expect(description).toContain("保存済みグループ表示の期間内");
    expect(description).toContain("transactionsをgroup_accountsで絞り直さない");
    expect(description).toContain("account_idがNULLの場合もある");
    expect(description).toContain("通常明細だけを数え");
    expect(description).toContain(
      "(transactions.account_id, transactions.transfer_target_account_id, transactions.transfer_counterparty_key, transactions.date, ABS(transactions.amount))",
    );
  });

  it("bindしたgroupIdを使う自由なSELECTを実行する", async () => {
    const result = await executeReadOnlyQuery(
      db,
      `SELECT t.description, t.amount
       FROM transactions t
       JOIN group_accounts ga ON ga.account_id = t.account_id
       WHERE ga.group_id = :groupId AND t.category = '食費'
      ORDER BY t.amount DESC`,
      "group-a",
      databasePath,
    );

    expect(result).toEqual({
      columns: ["description", "amount"],
      rows: [{ description: "店舗 A", amount: 3_000 }],
      rowCount: 1,
      truncated: false,
    });
  });

  it("group filterのないSQLもserver-side viewで現在groupへ限定する", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT description, amount FROM transactions ORDER BY amount DESC",
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ description: "店舗 A", amount: 3_000 }],
      rowCount: 1,
      truncated: false,
    });
  });

  it("通常取引はtransfer targetではなくsource accountでgroup scopeする", async () => {
    const now = new Date().toISOString();
    const selectedAccount = await db.query.accounts.findFirst({
      where: (accounts, { eq }) => eq(accounts.mfId, "account-a"),
    });
    const externalAccount = await db.query.accounts.findFirst({
      where: (accounts, { eq }) => eq(accounts.mfId, "account-b"),
    });
    if (!selectedAccount || !externalAccount) throw new Error("Test accounts were not created.");

    await db.insert(schema.transactions).values({
      mfId: "malformed-external-expense",
      date: "2026-07-12",
      accountId: externalAccount.id,
      description: "External expense",
      amount: 1_000,
      type: "expense",
      transferTargetAccountId: selectedAccount.id,
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT description FROM transactions WHERE mf_id IS NULL AND description = 'External expense'",
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({ rows: [], rowCount: 0 });
  });

  it("groupIdを必要としないSELECTとCTEも実行できる", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "WITH value AS (SELECT 'delete' AS text) SELECT text FROM value",
        "",
        databasePath,
      ),
    ).resolves.toEqual({
      columns: ["text"],
      rows: [{ text: "delete" }],
      rowCount: 1,
      truncated: false,
    });
  });

  it("column list付きCTEを実行できる", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "WITH totals(month, amount) AS (SELECT '2026-07', 100) SELECT * FROM totals",
        "",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ month: "2026-07", amount: 100 }],
    });
  });

  it("subquery内で定義したCTEをそのquery scope内で実行できる", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT * FROM (WITH totals AS (SELECT 100 AS amount) SELECT * FROM totals)",
        "",
        databasePath,
      ),
    ).resolves.toMatchObject({ rows: [{ amount: 100 }] });

    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT * FROM (WITH totals AS (SELECT 100 AS amount) SELECT * FROM totals) nested JOIN totals",
        "",
        databasePath,
      ),
    ).rejects.toThrow("許可されていないテーブル totals は参照できません。");
  });

  it("nested CTEがouter CTEと同じ名前をshadowできる", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "WITH value AS (SELECT * FROM (WITH value AS (SELECT 1 AS amount) SELECT * FROM value)) SELECT * FROM value",
        "",
        databasePath,
      ),
    ).resolves.toMatchObject({ rows: [{ amount: 1 }] });
  });

  it.each([
    'SELECT description FROM "transactions"',
    'WITH value AS (SELECT 1 AS amount) SELECT amount FROM "value"',
    'WITH "value" AS (SELECT 1 AS amount) SELECT amount FROM "value"',
  ])("allowlist内のquoted tableまたはCTEを実行できる: %s", async (sql) => {
    await expect(executeReadOnlyQuery(db, sql, "group-a", databasePath)).resolves.toMatchObject({
      rowCount: 1,
    });
  });

  it("RECURSIVE keywordなしの自己参照CTEを拒否する", async () => {
    for (const sql of [
      "WITH cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt) SELECT max(x) FROM cnt",
      'WITH "cnt"(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM "cnt") SELECT max(x) FROM "cnt"',
    ]) {
      await expect(executeReadOnlyQuery(db, sql, "", databasePath)).rejects.toThrow(
        "再帰CTEは使用できません。",
      );
    }
  });

  it("末尾の行コメントを外側のLIMITで壊さない", async () => {
    await expect(
      executeReadOnlyQuery(db, "SELECT 1 AS value -- explanation", "", databasePath),
    ).resolves.toEqual({
      columns: ["value"],
      rows: [{ value: 1 }],
      rowCount: 1,
      truncated: false,
    });
  });

  it("重複した結果列名を保持できるよう自動で区別する", async () => {
    await expect(
      executeReadOnlyQuery(db, "SELECT 1 AS id, 2 AS id", "", databasePath),
    ).resolves.toEqual({
      columns: ["id", "id:1"],
      rows: [{ id: 1, "id:1": 2 }],
      rowCount: 1,
      truncated: false,
    });
  });

  it("main schemaを指定したgroup viewの迂回を拒否する", async () => {
    await expect(
      executeReadOnlyQuery(db, "SELECT * FROM main.transactions", "group-a", databasePath),
    ).rejects.toThrow("データベースschemaを直接指定するSQLは実行できません。");
  });

  it("parenthesized source list内の未許可tableを拒否する", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT 1 FROM (transactions AS window, sqlite_master)",
        "group-a",
        databasePath,
      ),
    ).rejects.toThrow("許可されていないテーブル sqlite_master は参照できません。");
  });

  it("schema名と同じtable aliasを許可する", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT source.description FROM transactions AS source",
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ description: "店舗 A" }],
    });
  });

  it("group境界transferの外部account情報とraw IDを匿名化する", async () => {
    const now = new Date().toISOString();
    const accounts = await db.query.accounts.findMany();
    const selectedAccount = accounts.find(({ mfId }) => mfId === "account-a");
    const externalAccount = accounts.find(({ mfId }) => mfId === "account-b");
    if (!selectedAccount || !externalAccount) throw new Error("Test accounts were not created.");

    await db.insert(schema.transactions).values({
      mfId: "boundary-transfer",
      date: "2026-07-12",
      accountId: externalAccount.id,
      description: "Boundary transfer",
      amount: 10_000,
      type: "transfer",
      isTransfer: true,
      transferTarget: "Card A",
      transferTargetAccountId: selectedAccount.id,
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      executeReadOnlyQuery(
        db,
        `SELECT mf_id, account_id, transfer_target, transfer_target_account_id, is_internal_transfer
         FROM transactions
         WHERE description = 'Boundary transfer'`,
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          mf_id: null,
          account_id: null,
          transfer_target: "Card A",
          transfer_target_account_id: selectedAccount.id,
          is_internal_transfer: 0,
        },
      ],
    });
  });

  it("group境界transferでも両口座に共通groupがあれば内部振替として公開する", async () => {
    const now = new Date().toISOString();
    const accounts = await db.query.accounts.findMany();
    const selectedAccount = accounts.find(({ mfId }) => mfId === "account-a");
    const externalAccount = accounts.find(({ mfId }) => mfId === "account-b");
    if (!selectedAccount || !externalAccount) throw new Error("Test accounts were not created.");

    await db.insert(schema.groups).values({
      id: "group-c",
      name: "Group C",
      isCurrent: false,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.groupAccounts).values([
      {
        groupId: "group-c",
        accountId: selectedAccount.id,
        createdAt: now,
        updatedAt: now,
      },
      {
        groupId: "group-c",
        accountId: externalAccount.id,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(schema.transactions).values({
      mfId: "internal-boundary-transfer",
      date: "2026-07-12",
      accountId: externalAccount.id,
      description: "Internal boundary transfer",
      amount: 10_000,
      type: "transfer",
      isTransfer: true,
      transferTarget: "Card A",
      transferTargetAccountId: selectedAccount.id,
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      executeReadOnlyQuery(
        db,
        `SELECT is_internal_transfer
         FROM transactions
         WHERE description = 'Internal boundary transfer'`,
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ is_internal_transfer: 1 }],
    });
  });

  it("外部振替相手をraw IDなしのstable keyで区別する", async () => {
    const now = new Date().toISOString();
    const accounts = await db.query.accounts.findMany();
    const selectedAccount = accounts.find(({ mfId }) => mfId === "account-a");
    const externalAccount = accounts.find(({ mfId }) => mfId === "account-b");
    if (!selectedAccount || !externalAccount) throw new Error("Test accounts were not created.");

    const anotherExternalAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "account-c",
        name: "Card C",
        type: "card",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    await db.insert(schema.transactions).values([
      {
        mfId: "outbound-transfer-a",
        date: "2026-07-12",
        accountId: selectedAccount.id,
        description: "Outbound transfer A",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        transferTarget: "Card B",
        transferTargetAccountId: externalAccount.id,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "outbound-transfer-b",
        date: "2026-07-12",
        accountId: selectedAccount.id,
        description: "Outbound transfer B",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        transferTarget: "Card C",
        transferTargetAccountId: anotherExternalAccount.id,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "outbound-transfer-a-duplicate",
        date: "2026-07-12",
        accountId: selectedAccount.id,
        description: "Outbound transfer A duplicate",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        transferTarget: "Card B",
        transferTargetAccountId: externalAccount.id,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "inbound-transfer-a",
        date: "2026-07-12",
        accountId: externalAccount.id,
        description: "Inbound transfer A",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        transferTarget: "Account A",
        transferTargetAccountId: selectedAccount.id,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "inbound-transfer-b",
        date: "2026-07-12",
        accountId: anotherExternalAccount.id,
        description: "Inbound transfer B",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        transferTarget: "Account A",
        transferTargetAccountId: selectedAccount.id,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "inbound-transfer-a-duplicate",
        date: "2026-07-12",
        accountId: externalAccount.id,
        description: "Inbound transfer A duplicate",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        transferTarget: "Account A",
        transferTargetAccountId: selectedAccount.id,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const result = await executeReadOnlyQuery(
      db,
      `SELECT transfer_target_account_id, transfer_counterparty_key
       FROM transactions
       WHERE description LIKE 'Outbound transfer%'
       ORDER BY description`,
      "group-a",
      databasePath,
    );
    const keys = result.rows.map(({ transfer_counterparty_key }) => transfer_counterparty_key);

    expect(
      result.rows.every(({ transfer_target_account_id }) => transfer_target_account_id === null),
    ).toBe(true);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys.every((key) => /^external:\d+$/.test(String(key)))).toBe(true);

    const inboundResult = await executeReadOnlyQuery(
      db,
      `SELECT account_id, transfer_counterparty_key
       FROM transactions
       WHERE description LIKE 'Inbound transfer%'
       ORDER BY description`,
      "group-a",
      databasePath,
    );
    const inboundKeys = inboundResult.rows.map(
      ({ transfer_counterparty_key }) => transfer_counterparty_key,
    );

    expect(inboundResult.rows.every(({ account_id }) => account_id === null)).toBe(true);
    expect(inboundKeys).toHaveLength(3);
    expect(new Set(inboundKeys).size).toBe(2);
    expect(inboundKeys[0]).toBe(inboundKeys[1]);
    expect(inboundKeys.every((key) => /^external:\d+$/.test(String(key)))).toBe(true);
  });

  it("endpoint口座IDが未解決の振替をsandboxから除外する", async () => {
    const now = new Date().toISOString();
    const selectedAccount = await db.query.accounts.findFirst({
      where: (accounts, { eq }) => eq(accounts.mfId, "account-a"),
    });
    if (!selectedAccount) throw new Error("Test account was not created.");

    await db.insert(schema.transactions).values([
      {
        mfId: "unresolved-outbound-transfer",
        date: "2026-07-12",
        accountId: selectedAccount.id,
        description: "Unresolved outbound transfer",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        mfId: "unresolved-inbound-transfer",
        date: "2026-07-12",
        accountId: null,
        description: "Unresolved inbound transfer",
        amount: 10_000,
        type: "transfer",
        isTransfer: true,
        transferTarget: "Account A",
        transferTargetAccountId: selectedAccount.id,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await expect(
      executeReadOnlyQuery(
        db,
        `SELECT description
         FROM transactions
         WHERE description LIKE 'Unresolved % transfer'`,
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({ rows: [], rowCount: 0 });
  });

  it("global groupではfallback accountの未照合holdingを保持する", async () => {
    const now = new Date().toISOString();
    const fallbackAccount = await db
      .insert(schema.accounts)
      .values({
        mfId: "unknown",
        name: "-",
        type: "manual",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const holding = await db
      .insert(schema.holdings)
      .values({
        mfId: "unmatched-holding",
        accountId: fallbackAccount.id,
        name: "Unmatched Asset",
        type: "asset",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const snapshot = await db
      .insert(schema.dailySnapshots)
      .values({
        groupId: "0",
        date: "2026-07-12",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    await db.insert(schema.holdingValues).values({
      holdingId: holding.id,
      snapshotId: snapshot.id,
      amount: 12_345,
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      executeReadOnlyQuery(
        db,
        `SELECT h.name, hv.amount
         FROM holdings h
         JOIN holding_values hv ON hv.holding_id = h.id
         JOIN group_accounts ga ON ga.account_id = h.account_id
         WHERE ga.group_id = :groupId`,
        "0",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ name: "Unmatched Asset", amount: 12_345 }],
      rowCount: 1,
    });
  });

  it("refreshとのversionを保証できないanalytics reportをsandboxへ公開しない", async () => {
    const now = new Date().toISOString();
    await db.insert(schema.analyticsReports).values({
      groupId: "group-a",
      date: "2026-07-24",
      summary: "古い分析",
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      executeReadOnlyQuery(db, "SELECT summary FROM analytics_reports", "group-a", databasePath),
    ).resolves.toMatchObject({ rows: [], rowCount: 0 });
  });

  it("最新global snapshotのholding値を選択group口座へ限定する", async () => {
    const now = new Date().toISOString();
    const account = await db.query.accounts.findFirst({
      where: (accounts, { eq }) => eq(accounts.mfId, "account-a"),
    });
    if (!account) throw new Error("Test account was not created.");

    const oldHolding = await db
      .insert(schema.holdings)
      .values({
        mfId: "holding-a-old",
        accountId: account.id,
        name: "Asset A",
        type: "asset",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const currentHolding = await db
      .insert(schema.holdings)
      .values({
        mfId: "holding-a-current",
        accountId: account.id,
        name: "Asset A",
        type: "asset",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const incompleteHolding = await db
      .insert(schema.holdings)
      .values({
        mfId: "holding-a-incomplete",
        accountId: account.id,
        name: "Asset A",
        type: "asset",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const selectedSnapshot = await db
      .insert(schema.dailySnapshots)
      .values({
        groupId: "0",
        date: "2026-07-11",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const externalSnapshot = await db
      .insert(schema.dailySnapshots)
      .values({
        groupId: "group-b",
        date: "2026-07-12",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const incompleteSnapshot = await db
      .insert(schema.dailySnapshots)
      .values({
        groupId: "0",
        date: "2026-07-13",
        refreshCompleted: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    await db.insert(schema.holdingValues).values([
      {
        holdingId: oldHolding.id,
        snapshotId: selectedSnapshot.id,
        amount: 10_000,
        createdAt: now,
        updatedAt: now,
      },
      {
        holdingId: currentHolding.id,
        snapshotId: externalSnapshot.id,
        amount: 20_000,
        createdAt: now,
        updatedAt: now,
      },
      {
        holdingId: incompleteHolding.id,
        snapshotId: incompleteSnapshot.id,
        amount: 30_000,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await expect(
      executeReadOnlyQuery(
        db,
        `SELECT ds.group_id, hv.amount
         FROM daily_snapshots ds
         JOIN holding_values hv ON hv.snapshot_id = ds.id
         ORDER BY hv.amount`,
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ group_id: "group-a", amount: 10_000 }],
      rowCount: 1,
    });
  });

  it("最新global snapshotが空なら過去のholding値を引き継がない", async () => {
    const now = new Date().toISOString();
    const account = await db.query.accounts.findFirst({
      where: (accounts, { eq }) => eq(accounts.mfId, "account-a"),
    });
    if (!account) throw new Error("Test account was not created.");

    const oldHolding = await db
      .insert(schema.holdings)
      .values({
        mfId: "holding-a-old",
        accountId: account.id,
        name: "Asset A",
        type: "asset",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const oldSnapshot = await db
      .insert(schema.dailySnapshots)
      .values({
        groupId: "0",
        date: "2026-07-11",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    await db.insert(schema.dailySnapshots).values({
      groupId: "0",
      date: "2026-07-12",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.holdingValues).values({
      holdingId: oldHolding.id,
      snapshotId: oldSnapshot.id,
      amount: 10_000,
      createdAt: now,
      updatedAt: now,
    });

    await expect(
      executeReadOnlyQuery(
        db,
        `SELECT
           (SELECT COUNT(*) FROM holdings) AS holding_count,
           (SELECT date FROM daily_snapshots) AS snapshot_date`,
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ holding_count: 0, snapshot_date: "2026-07-12" }],
      rowCount: 1,
    });
  });

  it.each([
    ["0", [{ month: "2026-06", transaction_count: 7 }]],
    ["group-a", [{ month: "2026-07", transaction_count: 1 }]],
    ["group-b", []],
  ])("cash_flow_periodsは選択中の表示(%s)の記録だけを返す", async (groupId, rows) => {
    const now = new Date().toISOString();
    await db.insert(schema.cashFlowPeriods).values({
      month: "2026-06",
      periodStart: "2026-06-01",
      periodEnd: "2026-06-30",
      transactionCount: 7,
      createdAt: now,
      updatedAt: now,
    });
    await createTestGroupCashFlowPeriod(db, {
      groupId: "group-a",
      month: "2026-07",
      periodStart: "2026-07-01",
      periodEnd: "2026-07-31",
      items: [{ mfId: "transaction-a", type: "expense" }],
    });

    const result = await executeReadOnlyQuery(
      db,
      "SELECT month, transaction_count FROM cash_flow_periods ORDER BY month",
      groupId,
      databasePath,
    );

    expect(result.rows).toEqual(rows);
  });

  it("schema外のtableを拒否する", async () => {
    await expect(
      executeReadOnlyQuery(db, "SELECT name FROM sqlite_master", "group-a", databasePath),
    ).rejects.toThrow("許可されていないテーブル sqlite_master は参照できません。");
  });

  it.each([
    "group_cash_flow_periods",
    "group_cash_flow_items",
    "cash_flow_refetch_months",
    "imported_payments",
  ])("chat query から %s を参照できない", async (table) => {
    await expect(
      executeReadOnlyQuery(db, `SELECT * FROM ${table}`, "group-a", databasePath),
    ).rejects.toThrow(`許可されていないテーブル ${table} は参照できません。`);
  });

  it.each([
    'SELECT name FROM/**/"sqlite_schema"',
    "SELECT name FROM/**/[sqlite_schema]",
    "SELECT name FROM (sqlite_schema)",
    "SELECT transactions.description, sqlite_schema.name FROM transactions, sqlite_schema",
    'SELECT transactions.description, sqlite_schema.name FROM transactions, "sqlite_schema"',
  ])("allowlistを迂回するtable参照を拒否する: %s", async (sql) => {
    await expect(executeReadOnlyQuery(db, sql, "group-a", databasePath)).rejects.toThrow(
      /(?:テーブル名はschemaに記載された形式|許可されていないテーブル sqlite_schema)/,
    );
  });

  it("serialized resultがbyte budgetを超えた時点で打ち切る", async () => {
    await db
      .update(schema.transactions)
      .set({ description: "x".repeat(40_000) })
      .where(eq(schema.transactions.mfId, "transaction-a"))
      .run();

    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT description || description AS value FROM transactions",
        "group-a",
        databasePath,
      ),
    ).resolves.toEqual({
      columns: ["value"],
      rows: [],
      rowCount: 0,
      truncated: true,
    });
  });

  it("同名結果列をlibsqlの一意な列名で値を失わず返す", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT 1 AS duplicate_name, 2 AS duplicate_name",
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      columns: ["duplicate_name", "duplicate_name:1"],
      rows: [{ duplicate_name: 1, "duplicate_name:1": 2 }],
    });
  });

  it("sandbox query processで日本時間を使用する", async () => {
    await expect(
      executeReadOnlyQuery(
        db,
        "SELECT datetime('2026-07-24 15:30:00', 'localtime') AS local_datetime",
        "group-a",
        databasePath,
      ),
    ).resolves.toMatchObject({
      rows: [{ local_datetime: "2026-07-25 00:30:00" }],
    });
  });

  it("execution deadlineで高コストqueryを中断する", async () => {
    const now = new Date().toISOString();
    const account = await db.query.accounts.findFirst({
      where: (accounts, { eq }) => eq(accounts.mfId, "account-a"),
    });
    if (!account) throw new Error("Test account was not created.");

    await db.insert(schema.transactions).values(
      Array.from({ length: 249 }, (_, index) => ({
        mfId: `timeout-transaction-${index}`,
        date: "2026-07-12",
        accountId: account.id,
        description: `Test transaction ${index}`,
        amount: index + 1,
        type: "expense",
        createdAt: now,
        updatedAt: now,
      })),
    );

    await expect(
      executeReadOnlyQuery(
        db,
        `SELECT COUNT(*) AS count
         FROM transactions a
         JOIN transactions b ON 1 = 1
         JOIN transactions c ON 1 = 1
         JOIN transactions d ON 1 = 1`,
        "group-a",
        databasePath,
      ),
    ).rejects.toThrow("SQLの実行時間が上限を超えました。");
  });

  it("request abort時に高コストquery subprocessを中断する", async () => {
    const now = new Date().toISOString();
    const account = await db.query.accounts.findFirst({
      where: (accounts, { eq }) => eq(accounts.mfId, "account-a"),
    });
    if (!account) throw new Error("Test account was not created.");

    await db.insert(schema.transactions).values(
      Array.from({ length: 249 }, (_, index) => ({
        mfId: `abort-transaction-${index}`,
        date: "2026-07-12",
        accountId: account.id,
        description: `Test transaction ${index}`,
        amount: index + 1,
        type: "expense",
        createdAt: now,
        updatedAt: now,
      })),
    );

    const abortController = new AbortController();
    const abortReason = new Error("request aborted");
    const result = executeReadOnlyQuery(
      db,
      `SELECT COUNT(*) AS count
       FROM transactions a
       JOIN transactions b ON 1 = 1
       JOIN transactions c ON 1 = 1
       JOIN transactions d ON 1 = 1`,
      "group-a",
      databasePath,
      abortController.signal,
    );
    setTimeout(() => abortController.abort(abortReason), 20);

    await expect(result).rejects.toBe(abortReason);
  });

  it("computed cellがSQLite heap上限を超える前にqueryを中断する", async () => {
    const commonTableExpressions = ["value_0(value) AS (SELECT 'x')"];
    for (let index = 1; index <= 27; index += 1) {
      commonTableExpressions.push(
        `value_${index}(value) AS (
          SELECT value || value FROM value_${index - 1}
        )`,
      );
    }

    await expect(
      executeReadOnlyQuery(
        db,
        `WITH ${commonTableExpressions.join(",")}
         SELECT value FROM value_27`,
        "group-a",
        databasePath,
      ),
    ).rejects.toThrow(/memory|上限/);
  });
});

describe("normalizeReadOnlySql", () => {
  it.each([
    "INSERT INTO groups (id) VALUES ('x')",
    "UPDATE groups SET name = 'x'",
    "DELETE FROM groups",
    "DROP TABLE groups",
    "REPLACE INTO groups (id) VALUES ('x')",
    "WITH value AS (SELECT 1) DELETE FROM groups",
    "PRAGMA table_info(groups)",
  ])("書き込みまたは管理SQLを拒否する: %s", (sql) => {
    expect(() => normalizeReadOnlySql(sql)).toThrow(/read-only SQL|データを変更/);
  });

  it("複数ステートメントを拒否する", () => {
    expect(() => normalizeReadOnlySql("SELECT 1; SELECT 2")).toThrow(
      "一度に実行できるSQLは1文だけです。",
    );
  });

  it.each([
    "SELECT readfile('/etc/hosts')",
    "SELECT writefile('/tmp/output', 'content')",
    "SELECT load_extension('/tmp/extension')",
    `SELECT substr(CAST("readfile"('/etc/hosts') AS TEXT), 1, 20)`,
    "SELECT [writefile]('/tmp/output', 'content')",
  ])("filesystemへアクセスするSQL関数を拒否する: %s", (sql) => {
    expect(() => normalizeReadOnlySql(sql)).toThrow(
      "filesystemへアクセスするSQL関数は使用できません。",
    );
  });

  it.each([
    "SELECT '--', randomblob(67108864)",
    "SELECT '/*', load_extension('/tmp/extension')",
    `SELECT "randomblob"(67108864)`,
  ])("文字列内のcomment markerで後続の禁止関数を隠せない: %s", (sql) => {
    expect(() => normalizeReadOnlySql(sql)).toThrow(/実行量|filesystem/);
  });

  it("長すぎるSQLを拒否する", () => {
    expect(() => normalizeReadOnlySql(`SELECT '${"x".repeat(5_000)}'`)).toThrow(
      "SQLは5000文字以内で指定してください。",
    );
  });

  it("文字列とコメント内の禁止語はSQL操作として扱わない", () => {
    expect(normalizeReadOnlySql("/* delete */ SELECT 'update' AS text;")).toBe(
      "/* delete */ SELECT 'update' AS text",
    );
  });

  it("read-only replace functionを許可する", () => {
    expect(normalizeReadOnlySql("SELECT replace(description, ' ', '') FROM transactions")).toBe(
      "SELECT replace(description, ' ', '') FROM transactions",
    );
  });

  it("末尾コメント前のstatement terminatorを除去する", () => {
    expect(normalizeReadOnlySql("SELECT 1; -- explanation")).toBe("SELECT 1 -- explanation");
  });

  it("文字列内のschema風テキストを許可する", () => {
    expect(normalizeReadOnlySql("SELECT 'main.transactions' AS text")).toBe(
      "SELECT 'main.transactions' AS text",
    );
  });

  it.each([
    `SELECT COUNT(*)
     FROM transactions a
     JOIN transactions b ON 1 = 1
     JOIN transactions c ON 1 = 1
     JOIN transactions d ON 1 = 1
     JOIN transactions e ON 1 = 1
     JOIN transactions f ON 1 = 1
     JOIN transactions g ON 1 = 1
     JOIN transactions h ON 1 = 1
     JOIN transactions i ON 1 = 1
     JOIN transactions j ON 1 = 1`,
    `SELECT COUNT(*)
     FROM transactions a, transactions b, transactions c, transactions d, transactions e,
          transactions f, transactions g, transactions h, transactions i, transactions j`,
    `SELECT COUNT(*)
     FROM transactions a, transactions b, transactions c, transactions d, transactions e,
          transactions f
     JOIN transactions g ON 1 = 1
     JOIN transactions h ON 1 = 1
     JOIN transactions i ON 1 = 1
     JOIN transactions j ON 1 = 1`,
    `SELECT COUNT(*)
     FROM (transactions a, transactions b, transactions c, transactions d, transactions e,
           transactions f, transactions g, transactions h, transactions i, transactions j)`,
    `SELECT COUNT(*)
     FROM transactions AS window, transactions b, transactions c, transactions d,
          transactions e, transactions f, transactions g, transactions h, transactions i,
          transactions j`,
  ])("explicit JOINとcomma-style sourceを合計8個までに制限する", (sql) => {
    expect(() => normalizeReadOnlySql(sql)).toThrow("JOINは8個以内で指定してください。");
  });

  it.each([
    `SELECT COUNT(*) FROM ${Array.from(
      { length: 9 },
      (_, index) => `transactions source_${index}`,
    ).join(", ")}`,
    `SELECT COUNT(*) FROM transactions source_0 ${Array.from(
      { length: 8 },
      (_, index) => `JOIN transactions source_${index + 1} ON 1 = 1`,
    ).join(" ")}`,
  ])("上限ちょうど8個のsource joinを許可する", (sql) => {
    expect(normalizeReadOnlySql(sql)).toBe(sql);
  });

  it("source以外のcommaはJOINとして数えない", () => {
    const sql =
      "WITH value AS (SELECT 1), other AS (SELECT 2) SELECT coalesce(value, other), value FROM transactions";

    expect(normalizeReadOnlySql(sql)).toBe(sql);
  });

  it("global groupはNULLと解約済み口座の明細を含め、口座間の振替を内部振替にする", async () => {
    const now = new Date().toISOString();
    // Neither account is linked to group "0", as with closed accounts.
    const accounts = await db.query.accounts.findMany();
    const source = accounts.find(({ mfId }) => mfId === "account-a")!;
    const target = accounts.find(({ mfId }) => mfId === "account-b")!;
    const base = { date: "2026-07-12", createdAt: now, updatedAt: now };
    await db.insert(schema.transactions).values([
      {
        ...base,
        mfId: "unregistered-expense",
        accountId: null,
        description: "Unregistered expense",
        amount: 700,
        type: "expense",
      },
      {
        ...base,
        mfId: "unregistered-transfer",
        accountId: null,
        description: "Unregistered transfer",
        amount: 50,
        type: "transfer",
        isTransfer: true,
        transferTargetAccountId: source.id,
      },
      {
        ...base,
        mfId: "closed-transfer",
        accountId: source.id,
        description: "Closed transfer",
        amount: 9_000,
        type: "transfer",
        isTransfer: true,
        transferTargetAccountId: target.id,
      },
    ]);

    const rows = await executeReadOnlyQuery(
      db,
      "SELECT description, is_internal_transfer FROM transactions ORDER BY amount",
      "0",
      databasePath,
    );
    expect(rows.rows).toEqual([
      { description: "Unregistered expense", is_internal_transfer: 0 },
      { description: "店舗 A", is_internal_transfer: 0 },
      { description: "店舗 B", is_internal_transfer: 0 },
      { description: "Closed transfer", is_internal_transfer: 1 },
    ]);
    const summary = await getMonthlySummaryByMonth("2026-07", "0", db);
    expect(summary).toMatchObject({ totalIncome: 0, totalExpense: 8_700 });
  });

  it("global groupはaccountsの範囲を解約済み口座まで広げない", async () => {
    const result = await executeReadOnlyQuery(db, "SELECT id FROM accounts", "0", databasePath);

    expect(result.rows).toEqual([]);
  });

  it("global group以外は口座IDがNULLの明細を含めない", async () => {
    const now = new Date().toISOString();
    await db.insert(schema.transactions).values({
      mfId: "unregistered-expense",
      date: "2026-07-12",
      accountId: null,
      description: "Unregistered expense",
      amount: 700,
      type: "expense",
      createdAt: now,
      updatedAt: now,
    });

    const result = await executeReadOnlyQuery(
      db,
      "SELECT description FROM transactions WHERE description = 'Unregistered expense'",
      "group-a",
      databasePath,
    );

    expect(result.rows).toEqual([]);
  });
});
