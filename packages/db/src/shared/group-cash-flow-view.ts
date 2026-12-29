import { and, desc, eq, gt, lt, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Db } from "../index";
import { schema } from "../index";

export interface GroupCashFlowPeriodRange {
  id: number;
  periodStart: string;
  periodEnd: string;
}

function buildGroupCashFlowDateRangeCondition(
  date: SQLWrapper,
  periodStart: SQLWrapper | string,
  periodEnd: SQLWrapper | string,
): SQL {
  return sql`${date} >= ${periodStart} AND ${date} <= ${periodEnd}`;
}

export function buildGroupCashFlowDateRangeSql(
  dateExpression: string,
  periodStartExpression: string,
  periodEndExpression: string,
): string {
  return `${dateExpression} >= ${periodStartExpression} AND ${dateExpression} <= ${periodEndExpression}`;
}

export async function getGroupCashFlowPeriodRanges(
  db: Db,
  groupId: string,
): Promise<GroupCashFlowPeriodRange[]> {
  return db
    .select({
      id: schema.groupCashFlowPeriods.id,
      periodStart: schema.groupCashFlowPeriods.periodStart,
      periodEnd: schema.groupCashFlowPeriods.periodEnd,
    })
    .from(schema.groupCashFlowPeriods)
    .where(eq(schema.groupCashFlowPeriods.groupId, groupId))
    .all();
}

export function buildUncoveredGroupCashFlowDateCondition(
  periods: GroupCashFlowPeriodRange[],
): SQL | undefined {
  const uncoveredConditions = periods.map((period) =>
    or(
      lt(schema.transactions.date, period.periodStart),
      gt(schema.transactions.date, period.periodEnd),
    ),
  );

  return uncoveredConditions.length > 0 ? and(...uncoveredConditions) : undefined;
}

export async function getGroupCashFlowViewTransactions(
  db: Db,
  groupId: string,
  dateCondition?: SQL,
  accountId?: number,
) {
  const rows = await db
    .select({
      id: schema.transactions.id,
      mfId: schema.transactions.mfId,
      date: schema.transactions.date,
      category: schema.groupCashFlowItems.category,
      subCategory: schema.groupCashFlowItems.subCategory,
      description: schema.transactions.description,
      amount: schema.transactions.amount,
      type: schema.groupCashFlowItems.type,
      isTransfer: schema.groupCashFlowItems.isTransfer,
      isExcludedFromCalculation: schema.groupCashFlowItems.isExcludedFromCalculation,
      accountId: schema.transactions.accountId,
      accountName: schema.accounts.name,
      transferTargetAccountId: schema.transactions.transferTargetAccountId,
    })
    .from(schema.transactions)
    .innerJoin(
      schema.groupCashFlowItems,
      eq(schema.groupCashFlowItems.mfId, schema.transactions.mfId),
    )
    .innerJoin(
      schema.groupCashFlowPeriods,
      and(
        eq(schema.groupCashFlowPeriods.id, schema.groupCashFlowItems.periodId),
        eq(schema.groupCashFlowPeriods.groupId, groupId),
        buildGroupCashFlowDateRangeCondition(
          schema.transactions.date,
          schema.groupCashFlowPeriods.periodStart,
          schema.groupCashFlowPeriods.periodEnd,
        ),
      ),
    )
    .leftJoin(schema.accounts, eq(schema.accounts.id, schema.transactions.accountId))
    .where(
      and(
        dateCondition,
        accountId === undefined ? undefined : eq(schema.transactions.accountId, accountId),
      ),
    )
    .orderBy(
      desc(schema.transactions.date),
      desc(schema.groupCashFlowPeriods.periodStart),
      desc(schema.groupCashFlowPeriods.id),
    )
    .all();

  const seenTransactionIds = new Set<number>();
  return rows.filter((row) => {
    if (seenTransactionIds.has(row.id)) return false;
    seenTransactionIds.add(row.id);
    return true;
  });
}
