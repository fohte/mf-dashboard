import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../index";
import { schema } from "../index";

/** 現在のグループID（isCurrent=true）を取得 */
export async function getDefaultGroupId(db: Db): Promise<string | null> {
  const currentGroup = await db
    .select({ id: schema.groups.id })
    .from(schema.groups)
    .where(eq(schema.groups.isCurrent, true))
    .get();
  return currentGroup?.id ?? null;
}

/** グループIDを解決（指定がなければデフォルトを使用） */
export async function resolveGroupId(db: Db, groupId?: string): Promise<string | null> {
  return groupId ?? (await getDefaultGroupId(db));
}

/** グループに属するアカウントIDリストを取得 */
export async function getAccountIdsForGroup(db: Db, groupId: string): Promise<number[]> {
  const groupAccounts = await db
    .select({ accountId: schema.groupAccounts.accountId })
    .from(schema.groupAccounts)
    .where(eq(schema.groupAccounts.groupId, groupId))
    .all();
  return groupAccounts.map((ga) => ga.accountId);
}

/**
 * 口座で絞る条件。日付の範囲でも絞る場合は、単項プラスで口座の索引を使わせない。
 * SQLite が口座の索引を選ぶと、1 か月や 1 年分のために口座の全明細を読む。
 */
export function buildAccountCondition(accountIds: number[], hasDateRange: boolean) {
  const { accountId } = schema.transactions;
  return hasDateRange ? inArray(sql`+${accountId}`, accountIds) : inArray(accountId, accountIds);
}
