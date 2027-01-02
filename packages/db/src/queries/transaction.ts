import { asc, desc, eq, and, gte, lte, sql, inArray, or } from "drizzle-orm";
import { getDb, type Db, schema } from "../index";
import {
  buildUncoveredGroupCashFlowDateCondition,
  getGroupCashFlowPeriodRanges,
  getGroupCashFlowViewTransactions,
  getGroupCashFlowViewYears,
} from "../shared/group-cash-flow-view";
import {
  resolveGroupId,
  getAccountIdsForGroup,
  buildAccountCondition,
} from "../shared/group-filter";
import { transformTransferToIncome } from "../shared/transfer";

function selectTransactionRows(db: Db) {
  return db
    .select({
      id: schema.transactions.id,
      mfId: schema.transactions.mfId,
      date: schema.transactions.date,
      category: schema.transactions.category,
      subCategory: schema.transactions.subCategory,
      description: schema.transactions.description,
      amount: schema.transactions.amount,
      type: schema.transactions.type,
      isTransfer: schema.transactions.isTransfer,
      isExcludedFromCalculation: schema.transactions.isExcludedFromCalculation,
      accountId: schema.transactions.accountId,
      accountName: schema.accounts.name,
      transferTargetAccountId: schema.transactions.transferTargetAccountId,
    })
    .from(schema.transactions)
    .leftJoin(schema.accounts, eq(schema.accounts.id, schema.transactions.accountId));
}

// Same-day rows keep one order whichever index SQLite picks.
const LIST_ORDER = [
  desc(schema.transactions.date),
  asc(schema.transactions.accountId),
  asc(schema.transactions.id),
];

function sortTransactionsByDate<T extends { date: string | null }>(transactions: T[]) {
  return transactions.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
}

export async function getTransactions(
  options?: {
    limit?: number;
    groupId?: string;
    startDate?: string;
    endDate?: string;
    includeTransferTargetAccounts?: boolean;
  },
  db: Db = getDb(),
) {
  const groupId = await resolveGroupId(db, options?.groupId);
  if (!groupId) return [];

  const accountIds = await getAccountIdsForGroup(db, groupId);
  const dateCondition = and(
    options?.startDate ? gte(schema.transactions.date, options.startDate) : undefined,
    options?.endDate ? lte(schema.transactions.date, options.endDate) : undefined,
  );

  if (options?.includeTransferTargetAccounts) {
    if (accountIds.length === 0) return [];
    let query = selectTransactionRows(db)
      .where(
        and(
          or(
            inArray(schema.transactions.accountId, accountIds),
            inArray(schema.transactions.transferTargetAccountId, accountIds),
          ),
          dateCondition,
        ),
      )
      .orderBy(...LIST_ORDER);
    if (options.limit) query = query.limit(options.limit) as typeof query;
    return (await query.all()).map((transaction) =>
      transformTransferToIncome(transaction, accountIds),
    );
  }

  const periods = await getGroupCashFlowPeriodRanges(db, groupId);
  if (periods.length === 0) {
    if (accountIds.length === 0) return [];
    let query = selectTransactionRows(db)
      .where(and(buildAccountCondition(accountIds, Boolean(dateCondition)), dateCondition))
      .orderBy(...LIST_ORDER);
    if (options?.limit) query = query.limit(options.limit) as typeof query;
    return (await query.all()).map((transaction) =>
      transformTransferToIncome(transaction, accountIds),
    );
  }

  const uncoveredCondition = buildUncoveredGroupCashFlowDateCondition(periods);
  const fallbackTransactions =
    accountIds.length === 0
      ? []
      : await selectTransactionRows(db)
          .where(
            and(
              buildAccountCondition(accountIds, Boolean(dateCondition)),
              dateCondition,
              uncoveredCondition,
            ),
          )
          .orderBy(...LIST_ORDER)
          .all();
  const savedViewTransactions = await getGroupCashFlowViewTransactions(db, groupId, dateCondition);
  const transactions = sortTransactionsByDate([
    ...fallbackTransactions.map((transaction) =>
      transformTransferToIncome(transaction, accountIds),
    ),
    ...savedViewTransactions,
  ]);
  return options?.limit ? transactions.slice(0, options.limit) : transactions;
}

export async function getTransactionsByMonth(
  month: string,
  groupIdParam?: string,
  db: Db = getDb(),
) {
  const groupId = await resolveGroupId(db, groupIdParam);
  if (!groupId) return [];

  const startDate = `${month}-01`;
  const endDate = `${month}-31`;

  const accountIds = await getAccountIdsForGroup(db, groupId);
  const dateCondition = and(
    gte(schema.transactions.date, startDate),
    sql`${schema.transactions.date} <= ${endDate}`,
  );
  const periods = await getGroupCashFlowPeriodRanges(db, groupId);
  if (periods.length === 0) {
    if (accountIds.length === 0) return [];
    const results = await selectTransactionRows(db)
      .where(and(dateCondition, buildAccountCondition(accountIds, true)))
      .orderBy(...LIST_ORDER)
      .all();
    return results.map((transaction) => transformTransferToIncome(transaction, accountIds));
  }

  const uncoveredCondition = buildUncoveredGroupCashFlowDateCondition(periods);
  const fallbackTransactions =
    accountIds.length === 0
      ? []
      : await selectTransactionRows(db)
          .where(and(dateCondition, buildAccountCondition(accountIds, true), uncoveredCondition))
          .orderBy(...LIST_ORDER)
          .all();
  const savedViewTransactions = await getGroupCashFlowViewTransactions(db, groupId, dateCondition);
  return sortTransactionsByDate([
    ...fallbackTransactions.map((transaction) =>
      transformTransferToIncome(transaction, accountIds),
    ),
    ...savedViewTransactions,
  ]);
}

export async function getTransactionsByAccountId(
  accountId: number,
  groupIdParam?: string,
  db: Db = getDb(),
) {
  const groupId = await resolveGroupId(db, groupIdParam);
  if (!groupId) return [];

  const accountIds = await getAccountIdsForGroup(db, groupId);
  if (accountIds.length === 0 || !accountIds.includes(accountId)) return [];

  const periods = await getGroupCashFlowPeriodRanges(db, groupId);
  if (periods.length === 0) {
    return await selectTransactionRows(db)
      .where(eq(schema.transactions.accountId, accountId))
      .orderBy(desc(schema.transactions.date))
      .all()
      .then((rows) =>
        rows.map(({ transferTargetAccountId: _transferTargetAccountId, ...row }) => row),
      );
  }

  const uncoveredCondition = buildUncoveredGroupCashFlowDateCondition(periods);
  const fallbackTransactions = await selectTransactionRows(db)
    .where(and(eq(schema.transactions.accountId, accountId), uncoveredCondition))
    .orderBy(desc(schema.transactions.date))
    .all();
  const savedViewTransactions = await getGroupCashFlowViewTransactions(
    db,
    groupId,
    undefined,
    accountId,
  );
  return sortTransactionsByDate(
    [...fallbackTransactions, ...savedViewTransactions].map(
      ({ transferTargetAccountId: _transferTargetAccountId, ...transaction }) => transaction,
    ),
  );
}

/** 明細がある年を新しい順に返す */
export async function getTransactionYears(groupIdParam?: string, db: Db = getDb()) {
  const groupId = await resolveGroupId(db, groupIdParam);
  if (!groupId) return [];

  const accountIds = await getAccountIdsForGroup(db, groupId);
  const periods = await getGroupCashFlowPeriodRanges(db, groupId);
  const uncoveredYears =
    accountIds.length === 0
      ? []
      : await db
          .selectDistinct({ year: sql<string>`substr(${schema.transactions.date}, 1, 4)` })
          .from(schema.transactions)
          .where(
            and(
              inArray(schema.transactions.accountId, accountIds),
              buildUncoveredGroupCashFlowDateCondition(periods),
            ),
          )
          .all();
  const savedViewYears = periods.length === 0 ? [] : await getGroupCashFlowViewYears(db, groupId);

  return [...new Set([...uncoveredYears, ...savedViewYears].map(({ year }) => year))].sort((a, b) =>
    b.localeCompare(a),
  );
}
