import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import type { Db } from "./index";
import * as schema from "./schema/schema";

/**
 * テスト用 DB を作成し、マイグレーションを適用して返す。
 * 既定はインメモリで、file URLを渡すと複数connectionを使うqueryも検証できる。
 * beforeAll で1回だけ呼び出し、テスト間は resetTestDb でデータをクリアする。
 */
export async function createTestDb(url = ":memory:"): Promise<Db> {
  const client = createClient({ url });
  const db = drizzle(client, { schema });

  // マイグレーション適用
  await migrate(db, {
    migrationsFolder: join(import.meta.dirname, "../drizzle"),
  });

  return db;
}

/**
 * 全テーブルのデータをクリアする。
 * beforeEach で呼び出してテスト間の分離を保証する。
 */
export async function resetTestDb(db: Db): Promise<void> {
  // FK の依存順に削除
  await db.delete(schema.groupCashFlowPeriods).run();
  await db.delete(schema.holdingValues).run();
  await db.delete(schema.dailySnapshots).run();
  await db.delete(schema.holdings).run();
  await db.delete(schema.accountStatuses).run();
  await db.delete(schema.transactions).run();
  await db.delete(schema.importedPayments).run();
  await db.delete(schema.manualExpenses).run();
  await db.delete(schema.cashFlowPeriods).run();
  await db.delete(schema.cashFlowRefetchMonths).run();
  await db.delete(schema.bankForecastManualEvents).run();
  await db.delete(schema.bankForecastDismissals).run();
  await db.delete(schema.assetHistoryCategories).run();
  await db.delete(schema.assetHistory).run();
  await db.delete(schema.spendingTargets).run();
  await db.delete(schema.groupAccounts).run();
  await db.delete(schema.accounts).run();
  await db.delete(schema.groups).run();
  await db.delete(schema.assetCategories).run();
  await db.delete(schema.institutionCategories).run();
}

/** テスト用グループ ID */
export const TEST_GROUP_ID = "test_group_001";

/**
 * テスト用グループを作成する。
 */
export async function createTestGroup(db: Db): Promise<string> {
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
  return TEST_GROUP_ID;
}

export async function createTestGroupCashFlowPeriod(
  db: Db,
  period: {
    groupId: string;
    month: string;
    periodStart: string;
    periodEnd: string;
    items: Array<{
      mfId: string;
      type: string;
      category?: string | null;
      subCategory?: string | null;
      isTransfer?: boolean;
      isExcludedFromCalculation?: boolean;
    }>;
  },
): Promise<number> {
  const timestamp = new Date().toISOString();
  const insertedPeriod = await db
    .insert(schema.groupCashFlowPeriods)
    .values({
      groupId: period.groupId,
      month: period.month,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .returning({ id: schema.groupCashFlowPeriods.id })
    .get();
  if (!insertedPeriod) throw new Error("Test group cash flow period was not inserted.");

  if (period.items.length > 0) {
    await db
      .insert(schema.groupCashFlowItems)
      .values(
        period.items.map((item) => ({
          periodId: insertedPeriod.id,
          mfId: item.mfId,
          type: item.type,
          category: item.category ?? null,
          subCategory: item.subCategory ?? null,
          isTransfer: item.isTransfer ?? false,
          isExcludedFromCalculation: item.isExcludedFromCalculation ?? false,
          createdAt: timestamp,
          updatedAt: timestamp,
        })),
      )
      .run();
  }

  return insertedPeriod.id;
}

/**
 * テスト用 DB の接続を閉じる。afterAll で呼び出す。
 */
export function closeTestDb(db: Db): void {
  (db as unknown as { $client: Client }).$client.close();
}
