import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import * as schema from "../schema/schema";
import { closeTestDb, createTestDb } from "../test-helpers";
import {
  ALL_GROUP_IDS,
  GROUP_ID,
  buildAccountCategoryMap,
  getGroupsForAccount as getGroupsForAccountByCategory,
} from "./accounts";
import { seedAssetHistory } from "./asset-history";
import { calcGroupTotals } from "./holdings";
import { createRandInt, createRng, forEachMonth, monthStr, type MonthRange } from "./shared";
import type { GroupMonthlyData } from "./transactions";

const range: MonthRange = {
  yearStart: 2025,
  monthStart: 2,
  yearEnd: 2030,
  monthEnd: 1,
};
const asOfDate = "2030-01-03";

describe("seedAssetHistory", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;

  beforeAll(async () => {
    db = await createTestDb();
    const timestamp = `${asOfDate}T00:00:00.000Z`;
    await db
      .insert(schema.groups)
      .values(
        ALL_GROUP_IDS.map((id, index) => ({
          id,
          name: `Group ${String.fromCharCode(65 + index)}`,
          isCurrent: id === GROUP_ID,
          createdAt: timestamp,
          updatedAt: timestamp,
        })),
      )
      .run();

    const accountCategoryMap = buildAccountCategoryMap();
    const getGroupsForAccount = (accountName: string) =>
      getGroupsForAccountByCategory(accountName, accountCategoryMap);
    const groupMonthlyData: Record<string, GroupMonthlyData> = Object.fromEntries(
      ALL_GROUP_IDS.map((id) => [id, { income: {}, expense: {}, catTotals: {} }]),
    );

    forEachMonth(range, (year, month) => {
      const monthKey = monthStr(year, month);
      for (const [index, groupId] of ALL_GROUP_IDS.entries()) {
        groupMonthlyData[groupId]!.income[monthKey] = 250_000 + index * 50_000;
        groupMonthlyData[groupId]!.expense[monthKey] = 0;
        groupMonthlyData[groupId]!.catTotals[monthKey] = {};
      }
    });

    await seedAssetHistory({
      db,
      range,
      now: () => timestamp,
      randInt: createRandInt(createRng(20300103)),
      totalAssets: calcGroupTotals(GROUP_ID, getGroupsForAccount).assets,
      asOfDate,
      groupMonthlyData,
      accountCategoryMap,
      getGroupsForAccount,
    });
  });

  afterAll(() => {
    if (db) closeTestDb(db);
  });

  test("keeps every total above the noise-adjusted floor", async () => {
    const history = await db.select().from(schema.assetHistory).all();

    for (const groupId of ALL_GROUP_IDS) {
      const groupHistory = history.filter(({ groupId: id }) => id === groupId);
      const latestTotal = groupHistory.find(({ date }) => date === asOfDate)?.totalAssets;
      const minimumTotal = Math.min(...groupHistory.map(({ totalAssets }) => totalAssets));

      expect(latestTotal).toBeDefined();
      expect(minimumTotal).toBeGreaterThanOrEqual(Math.floor(latestTotal! * 0.4 - 15_000));
      expect(minimumTotal).toBeGreaterThan(0);
    }
  });

  test("stores daily totals as whole yen amounts", async () => {
    const history = await db.select().from(schema.assetHistory).all();

    expect(history.every(({ totalAssets }) => Number.isInteger(totalAssets))).toBe(true);
  });

  test("keeps whole-group deposits above zero", async () => {
    const zeroWholeGroupDeposits = await db
      .select({ id: schema.assetHistoryCategories.id })
      .from(schema.assetHistoryCategories)
      .innerJoin(
        schema.assetHistory,
        eq(schema.assetHistoryCategories.assetHistoryId, schema.assetHistory.id),
      )
      .where(
        and(
          eq(schema.assetHistory.groupId, GROUP_ID),
          eq(schema.assetHistoryCategories.categoryName, "預金・現金"),
          eq(schema.assetHistoryCategories.amount, 0),
        ),
      )
      .all();

    expect(zeroWholeGroupDeposits).toHaveLength(0);
  });
});
