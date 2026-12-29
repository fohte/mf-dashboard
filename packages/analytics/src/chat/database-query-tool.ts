import type { Db } from "@mf-dashboard/db";
import {
  describeDatabaseSchema,
  executeReadOnlyQuery,
  READ_ONLY_QUERY_MAX_BYTES,
  READ_ONLY_QUERY_MAX_ROWS,
  READ_ONLY_QUERY_MAX_SQL_LENGTH,
  READ_ONLY_QUERY_TIMEOUT_MS,
} from "@mf-dashboard/db/queries/read-only-query";
import { tool } from "ai";
import { z } from "zod";

const MAX_CONCURRENT_DATABASE_QUERIES = 2;
let activeDatabaseQueries = 0;
const databaseQueryWaiters: Array<{
  abort: () => void;
  resolve: (release: () => void) => void;
  signal?: AbortSignal;
}> = [];

function createDatabaseQueryRelease(): () => void {
  let released = false;

  return () => {
    if (released) return;
    released = true;

    const waiter = databaseQueryWaiters.shift();
    if (waiter) {
      waiter.signal?.removeEventListener("abort", waiter.abort);
      waiter.resolve(createDatabaseQueryRelease());
      return;
    }
    activeDatabaseQueries -= 1;
  };
}

function acquireDatabaseQuerySlot(abortSignal?: AbortSignal): Promise<() => void> {
  abortSignal?.throwIfAborted();
  if (activeDatabaseQueries < MAX_CONCURRENT_DATABASE_QUERIES) {
    activeDatabaseQueries += 1;
    return Promise.resolve(createDatabaseQueryRelease());
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      abort: () => {
        const index = databaseQueryWaiters.indexOf(waiter);
        if (index >= 0) databaseQueryWaiters.splice(index, 1);
        reject(abortSignal?.reason ?? new Error("SQLの実行を中断しました。"));
      },
      resolve,
      signal: abortSignal,
    };
    abortSignal?.addEventListener("abort", waiter.abort, { once: true });
    databaseQueryWaiters.push(waiter);
  });
}

function getDatabaseDescription(): string {
  return `SQLiteデータベースへread-only SQLを実行する。
現在のグループIDは名前付きパラメータ :groupId としてサーバーがbindする。transactionsは現在のグループ表示に合う明細へ事前に限定済みのため、group_accountsや:groupIdで絞り直さない。表示済み明細は口座がgroup_accountsにない場合やaccount_idがNULLの場合もある。他のグループ別テーブルでは:groupIdを使用する。

利用可能なテーブルと物理カラム（Drizzle schemaから自動生成）:
${describeDatabaseSchema()}

- 具体的な明細、内訳、最大・最小、比較、推移など、質問に必要なSQLを自由に組み立ててよい

SELECTまたはWITHで始まる単一SQLだけを実行できる。SQLは最大${READ_ONLY_QUERY_MAX_SQL_LENGTH}文字、結果は最大${READ_ONLY_QUERY_MAX_ROWS}行・${READ_ONLY_QUERY_MAX_BYTES / 1024} KiB、実行時間は最大${READ_ONLY_QUERY_TIMEOUT_MS / 1_000}秒。`;
}

export function createDatabaseQueryTool(
  db: Db,
  groupId: string,
  beforeExecute: () => void = () => undefined,
) {
  return tool({
    description: getDatabaseDescription(),
    inputSchema: z.object({
      sql: z
        .string()
        .trim()
        .min(1)
        .max(READ_ONLY_QUERY_MAX_SQL_LENGTH)
        .describe(
          "実行するSQLiteのSELECTまたはWITH文。transactionsは現在グループに限定済みで、他のグループ別テーブルでは:groupIdを使用する",
        ),
    }),
    execute: async ({ sql }, { abortSignal }) => {
      beforeExecute();
      const release = await acquireDatabaseQuerySlot(abortSignal);
      try {
        return await executeReadOnlyQuery(db, sql, groupId, undefined, abortSignal);
      } finally {
        release();
      }
    },
  });
}
