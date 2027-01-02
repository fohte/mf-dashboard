import type { Db } from "../index";
import { getTransactions } from "../queries/transaction";
import * as schema from "../schema/schema";
import { getAccountIdsForGroup } from "../shared/group-filter";
import { createNormalTransactionMirrorKeys, hasNormalTransactionMirror } from "../shared/transfer";
import { GROUP_ID_INVESTMENT, GROUP_ID_LIVING } from "./accounts";
import { dateStr, daysInMonth, forEachMonth, monthStr, type MonthRange, type Now } from "./shared";

/**
 * Rows a saved group view needs so that it shows and aggregates the same as the group without one.
 * Must be read before the group has any period record.
 */
async function getGroupViewItems(db: Db, groupId: string) {
  const listed = await getTransactions({ groupId }, db);

  // The aggregation counts transfers from outside the group as expenses without listing them,
  // but a saved view only aggregates the rows it lists.
  const accountIds = new Set(await getAccountIdsForGroup(db, groupId));
  const transactions = await db.select().from(schema.transactions).all();
  const mirrorKeys = createNormalTransactionMirrorKeys(transactions);
  const outsideTransfers = transactions.filter(
    (t) =>
      t.type === "transfer" &&
      t.accountId !== null &&
      !accountIds.has(t.accountId) &&
      t.transferTargetAccountId !== null &&
      accountIds.has(t.transferTargetAccountId) &&
      !hasNormalTransactionMirror(t, mirrorKeys),
  );

  return [
    ...listed,
    ...outsideTransfers.map((t) => ({
      ...t,
      type: "expense",
      category: "支出",
      subCategory: null,
      isTransfer: false,
      isExcludedFromCalculation: false,
    })),
  ];
}

/** Records every month as fetched, for the "no group" view and for each group. */
export async function seedCashFlowPeriods(db: Db, range: MonthRange, now: Now): Promise<void> {
  const ts = now();
  const timestamps = { createdAt: ts, updatedAt: ts };
  const months: { month: string; periodStart: string; periodEnd: string }[] = [];
  forEachMonth(range, (y, m) => {
    months.push({
      month: monthStr(y, m),
      periodStart: dateStr(y, m, 1),
      periodEnd: dateStr(y, m, daysInMonth(y, m)),
    });
  });

  const transactions = await db
    .select({ date: schema.transactions.date })
    .from(schema.transactions)
    .all();
  await db
    .insert(schema.cashFlowPeriods)
    .values(
      months.map((period) => ({
        ...period,
        transactionCount: transactions.filter((t) => t.date.startsWith(period.month)).length,
        ...timestamps,
      })),
    )
    .run();

  for (const groupId of [GROUP_ID_INVESTMENT, GROUP_ID_LIVING]) {
    const items = await getGroupViewItems(db, groupId);
    for (const period of months) {
      const { id: periodId } = await db
        .insert(schema.groupCashFlowPeriods)
        .values({ groupId, ...period, ...timestamps })
        .returning({ id: schema.groupCashFlowPeriods.id })
        .get();
      const monthItems = items.filter((item) => item.date.startsWith(period.month));
      if (monthItems.length === 0) continue;
      await db
        .insert(schema.groupCashFlowItems)
        .values(
          monthItems.map((item) => ({
            periodId,
            mfId: item.mfId,
            type: item.type,
            category: item.category,
            subCategory: item.subCategory,
            isTransfer: item.isTransfer,
            isExcludedFromCalculation: item.isExcludedFromCalculation,
            ...timestamps,
          })),
        )
        .run();
    }
  }
}
