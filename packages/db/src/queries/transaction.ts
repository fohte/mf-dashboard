import { desc, eq, and, gte, sql, inArray, or } from "drizzle-orm";
import { getDb, type Db, schema } from "../index";
import {
  buildUncoveredGroupCashFlowDateCondition,
  getGroupCashFlowPeriodRanges,
  getGroupCashFlowViewTransactions,
} from "../shared/group-cash-flow-view";
import { resolveGroupId, getAccountIdsForGroup } from "../shared/group-filter";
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

function sortTransactionsByDate<T extends { date: string | null }>(transactions: T[]) {
  return transactions.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
}

export async function getTransactions(
  options?: {
    limit?: number;
    groupId?: string;
    startDate?: string;
    includeTransferTargetAccounts?: boolean;
  },
  db: Db = getDb(),
) {
  const groupId = await resolveGroupId(db, options?.groupId);
  if (!groupId) return [];

  const accountIds = await getAccountIdsForGroup(db, groupId);
  const startDateCondition = options?.startDate
    ? gte(schema.transactions.date, options.startDate)
    : undefined;

  if (options?.includeTransferTargetAccounts) {
    if (accountIds.length === 0) return [];
    let query = selectTransactionRows(db)
      .where(
        and(
          or(
            inArray(schema.transactions.accountId, accountIds),
            inArray(schema.transactions.transferTargetAccountId, accountIds),
          ),
          startDateCondition,
        ),
      )
      .orderBy(desc(schema.transactions.date));
    if (options.limit) query = query.limit(options.limit) as typeof query;
    return (await query.all()).map((transaction) =>
      transformTransferToIncome(transaction, accountIds),
    );
  }

  const periods = await getGroupCashFlowPeriodRanges(db, groupId);
  if (periods.length === 0) {
    if (accountIds.length === 0) return [];
    let query = selectTransactionRows(db)
      .where(and(inArray(schema.transactions.accountId, accountIds), startDateCondition))
      .orderBy(desc(schema.transactions.date));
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
              inArray(schema.transactions.accountId, accountIds),
              startDateCondition,
              uncoveredCondition,
            ),
          )
          .orderBy(desc(schema.transactions.date))
          .all();
  const savedViewTransactions = await getGroupCashFlowViewTransactions(
    db,
    groupId,
    startDateCondition,
  );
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
      .where(and(dateCondition, inArray(schema.transactions.accountId, accountIds)))
      .orderBy(desc(schema.transactions.date))
      .all();
    return results.map((transaction) => transformTransferToIncome(transaction, accountIds));
  }

  const uncoveredCondition = buildUncoveredGroupCashFlowDateCondition(periods);
  const fallbackTransactions =
    accountIds.length === 0
      ? []
      : await selectTransactionRows(db)
          .where(
            and(
              dateCondition,
              inArray(schema.transactions.accountId, accountIds),
              uncoveredCondition,
            ),
          )
          .orderBy(desc(schema.transactions.date))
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
