import { and, eq } from "drizzle-orm";
import type { Db, DbExecutor } from "../index";
import { schema } from "../index";
import type { GroupCashFlowPeriodReplacement } from "../types";
import { now } from "../utils";

const BATCH_SIZE = 500;

export async function hasGroupCashFlowPeriod(
  db: Db,
  groupId: string,
  month: string,
): Promise<boolean> {
  const period = await db
    .select({ id: schema.groupCashFlowPeriods.id })
    .from(schema.groupCashFlowPeriods)
    .where(
      and(
        eq(schema.groupCashFlowPeriods.groupId, groupId),
        eq(schema.groupCashFlowPeriods.month, month),
      ),
    )
    .get();
  return period !== undefined;
}

export async function replaceGroupCashFlowPeriod(
  db: DbExecutor,
  period: GroupCashFlowPeriodReplacement,
): Promise<number> {
  if (!period.isComplete) {
    throw new Error("Cannot replace an incomplete group cash flow period");
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period.month)) {
    throw new Error("Invalid group cash flow month");
  }
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(period.periodStart) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(period.periodEnd) ||
    period.periodStart > period.periodEnd
  ) {
    throw new Error("Invalid group cash flow period range");
  }

  const mfIds = new Set<string>();
  for (const item of period.items) {
    if (!item.mfId || item.mfId.startsWith("unknown")) {
      throw new Error("Invalid group cash flow item ID");
    }
    if (mfIds.has(item.mfId)) {
      throw new Error("Duplicate group cash flow item ID");
    }
    mfIds.add(item.mfId);
  }

  await db
    .delete(schema.groupCashFlowPeriods)
    .where(
      and(
        eq(schema.groupCashFlowPeriods.groupId, period.groupId),
        eq(schema.groupCashFlowPeriods.month, period.month),
      ),
    )
    .run();

  const timestamp = now();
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

  if (!insertedPeriod) throw new Error("Could not save group cash flow period");

  for (let index = 0; index < period.items.length; index += BATCH_SIZE) {
    const batch = period.items.slice(index, index + BATCH_SIZE).map((item) => ({
      periodId: insertedPeriod.id,
      mfId: item.mfId,
      type: item.type,
      category: item.category,
      subCategory: item.subCategory,
      isTransfer: item.isTransfer,
      isExcludedFromCalculation: item.isExcludedFromCalculation,
      createdAt: timestamp,
      updatedAt: timestamp,
    }));
    await db.insert(schema.groupCashFlowItems).values(batch).run();
  }

  return period.items.length;
}
