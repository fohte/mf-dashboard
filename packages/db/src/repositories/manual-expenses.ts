import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../index";
import { schema } from "../index";
import { now } from "../utils";

export type ManualExpense = typeof schema.manualExpenses.$inferSelect;

type NewManualExpense = Omit<
  typeof schema.manualExpenses.$inferInsert,
  "queuedAt" | "createdAt" | "updatedAt"
>;

function isBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as Error & { code?: unknown };
  return (typeof code === "string" && code.startsWith("SQLITE_BUSY")) || isBusyError(error.cause);
}

/** Retries `run` without blocking the event loop while another connection is writing. */
export async function retryOnBusy<T>(
  run: () => Promise<T>,
  { timeoutMs = 60_000, delayMs = 100 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return await run();
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function getManualExpense(
  db: Db,
  requestId: string,
): Promise<ManualExpense | undefined> {
  return db
    .select()
    .from(schema.manualExpenses)
    .where(eq(schema.manualExpenses.requestId, requestId))
    .get();
}

/** All records in the order they were queued. */
export async function getManualExpenses(db: Db): Promise<ManualExpense[]> {
  return db
    .select()
    .from(schema.manualExpenses)
    .orderBy(asc(schema.manualExpenses.queuedAt), sql`rowid`)
    .all();
}

export async function insertManualExpense(db: Db, expense: NewManualExpense): Promise<void> {
  const timestamp = now();
  await db
    .insert(schema.manualExpenses)
    .values({ ...expense, queuedAt: timestamp, createdAt: timestamp, updatedAt: timestamp })
    .run();
}

export async function updateManualExpense(
  db: Db,
  requestId: string,
  patch: Partial<Omit<ManualExpense, "requestId" | "createdAt" | "updatedAt">>,
): Promise<void> {
  await db
    .update(schema.manualExpenses)
    .set({ ...patch, updatedAt: now() })
    .where(eq(schema.manualExpenses.requestId, requestId))
    .run();
}
