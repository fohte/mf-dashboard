import { addDaysToIsoDateKey } from "@mf-dashboard/date-utils";
import { and, asc, desc, eq, gt, lt, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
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

/** 除外条件は明細の行ごとに期間の数だけ評価されるため、連続する期間はまとめる。 */
export function mergePeriods(periods: Array<{ periodStart: string; periodEnd: string }>) {
  const merged: Array<{ periodStart: string; periodEnd: string }> = [];
  for (const { periodStart, periodEnd } of [...periods].sort((a, b) =>
    a.periodStart.localeCompare(b.periodStart),
  )) {
    const last = merged.at(-1);
    if (last && periodStart <= addDaysToIsoDateKey(last.periodEnd, 1)) {
      if (periodEnd > last.periodEnd) last.periodEnd = periodEnd;
    } else {
      merged.push({ periodStart, periodEnd });
    }
  }
  return merged;
}

export function buildUncoveredGroupCashFlowDateCondition(
  periods: GroupCashFlowPeriodRange[],
): SQL | undefined {
  const uncoveredConditions = mergePeriods(periods).map((period) =>
    or(
      lt(schema.transactions.date, period.periodStart),
      gt(schema.transactions.date, period.periodEnd),
    ),
  );

  return uncoveredConditions.length > 0 ? and(...uncoveredConditions) : undefined;
}

function buildViewPeriodJoinCondition(groupId: string, hasDateRange = false) {
  const periodGroupId = schema.groupCashFlowPeriods.groupId;
  return and(
    eq(schema.groupCashFlowPeriods.id, schema.groupCashFlowItems.periodId),
    // The unary plus keeps SQLite from starting at the group's periods, which would read every
    // saved item before applying the date range.
    hasDateRange ? eq(sql`+${periodGroupId}`, groupId) : eq(periodGroupId, groupId),
    buildGroupCashFlowDateRangeCondition(
      schema.transactions.date,
      schema.groupCashFlowPeriods.periodStart,
      schema.groupCashFlowPeriods.periodEnd,
    ),
  );
}

/**
 * Distinct years (length 4) or months (length 7) that have a transaction in the group's cash flow:
 * saved views on the dates they cover, and transactions matching `uncoveredRows` elsewhere.
 */
export async function getCashFlowDatePrefixes(
  db: Db,
  groupId: string,
  length: 4 | 7,
  uncoveredRows: SQL | undefined,
): Promise<Set<string>> {
  const prefix = sql<string>`substr(${schema.transactions.date}, 1, ${sql.raw(String(length))})`;
  const periods = await getGroupCashFlowPeriodRanges(db, groupId);
  const uncovered = await db
    .selectDistinct({ prefix })
    .from(schema.transactions)
    .where(and(uncoveredRows, buildUncoveredGroupCashFlowDateCondition(periods)))
    .all();
  const saved =
    periods.length === 0
      ? []
      : await db
          .selectDistinct({ prefix })
          .from(schema.transactions)
          .innerJoin(
            schema.groupCashFlowItems,
            eq(schema.groupCashFlowItems.mfId, schema.transactions.mfId),
          )
          .innerJoin(schema.groupCashFlowPeriods, buildViewPeriodJoinCondition(groupId))
          .all();
  return new Set([...uncovered, ...saved].map((row) => row.prefix));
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
      buildViewPeriodJoinCondition(groupId, dateCondition !== undefined),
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
      asc(schema.transactions.mfId),
    )
    .all();

  const seenTransactionIds = new Set<number>();
  return rows.filter((row) => {
    if (seenTransactionIds.has(row.id)) return false;
    seenTransactionIds.add(row.id);
    return true;
  });
}
