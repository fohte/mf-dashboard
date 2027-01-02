import { existsSync } from "node:fs";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { getDbPath, getDbUrl } from "./db-path";
import * as schema from "./schema/schema";

const BUSY_TIMEOUT_MS = 10_000;

let _db: ReturnType<typeof drizzle<typeof schema>> | null = null;
let _client: Client | null = null;

export function isDatabaseAvailable(): boolean {
  return existsSync(getDbPath());
}

export function getDb() {
  if (!_db) {
    // The crawler server writes to the same file; without a busy timeout a commit fails at once.
    _client = createClient({ url: getDbUrl(), timeout: BUSY_TIMEOUT_MS });
    _db = drizzle(_client, { schema });
  }
  return _db;
}

export function closeDb() {
  if (_client) {
    _client.close();
    _client = null;
    _db = null;
  }
}

export type Db = LibSQLDatabase<typeof schema>;
export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbExecutor = Db | DbTransaction;

async function applyMigrations(db: Db): Promise<void> {
  const config = { migrationsFolder: join(import.meta.dirname, "../drizzle") };
  try {
    await migrate(db, config);
  } catch {
    // Another process may have applied the same migration concurrently.
    await migrate(db, config);
  }
}

export async function initDb() {
  const db = getDb();
  await applyMigrations(db);
  return db;
}

/**
 * Opens a separate migrated connection, or returns null instead of creating a missing database
 * (its existence selects the next crawl mode). It has no busy timeout, because waiting inside
 * SQLite blocks the event loop; callers retry busy errors asynchronously on a new connection.
 */
export async function openExistingDb(): Promise<{ db: Db; close: () => void } | null> {
  if (!isDatabaseAvailable()) return null;
  const client = createClient({ url: getDbUrl() });
  const db = drizzle(client, { schema });
  try {
    await applyMigrations(db);
  } catch (error) {
    client.close();
    throw error;
  }
  return { db, close: () => client.close() };
}

export { schema };

// Shared utilities
export * from "./shared/cash-flow-coverage";
export * from "./shared/group-filter";
export * from "./shared/transfer";
export * from "./shared/utils";

// Query modules
export * from "./queries/groups";
export * from "./queries/transaction";
export * from "./queries/summary";
export * from "./queries/account";
export * from "./queries/asset";
export * from "./queries/holding";
export * from "./queries/analytics";
