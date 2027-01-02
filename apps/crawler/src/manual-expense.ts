import { getJstTodayIsoDate } from "@mf-dashboard/date-utils";
import { type Db, openExistingDb } from "@mf-dashboard/db";
import {
  getManualExpense,
  getManualExpenses,
  insertManualExpense,
  type ManualExpense,
  retryOnBusy,
  updateManualExpense,
} from "@mf-dashboard/db/repository/manual-expenses";
import { findExistingTransactionMfIds } from "@mf-dashboard/db/repository/transactions";
import {
  acquireCrawlerRunLock,
  CrawlerAlreadyRunningError,
  EXPENSE_LOCK_SOURCE,
} from "./crawler-run-lock.js";
import { getExpenseOptionsPath, readSavedOptions } from "./expense-options.js";
import { error } from "./logger.js";
import { processManualExpense, type WithDb } from "./manual-expense-registration.js";
import { captureExceptionOnce } from "./observability.js";
import { getImportedHistoryRange } from "./transaction-import/importer.js";
import { normalizeImportedDescription } from "./transaction-import/reconcile.js";
import { notifyWebRefresh } from "./web-refresh.js";

// Below the MCP server's request timeout, so that it receives "processing" instead of aborting.
const RESPONSE_WAIT_MS = 45 * 1000;
const POLL_MS = 500;
const LOCK_RETRY_MS = 5000;
// Longer than the retry interval of a scheduled run that is waiting for the lock.
const NEXT_ITEM_DELAY_MS = 2000;
const WORKER_RETRY_MS = 30 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DatabaseUnavailableError extends Error {
  constructor() {
    super("The database has not been created yet.");
    this.name = "DatabaseUnavailableError";
  }
}

export interface ExpenseInput {
  requestId: string;
  date?: string;
  amount: number;
  description: string;
  source: string;
  category?: string;
  subCategory?: string;
  allowDuplicate: boolean;
}

export interface ExpenseRegistration {
  requestId: string;
  date: string;
  status: "queued" | "processing" | "not_registered" | "registered" | "unknown";
  reason?: string;
  candidates?: NonNullable<ManualExpense["candidates"]>;
  category: ManualExpense["categoryStatus"];
  sync: ManualExpense["syncStatus"];
}

function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** Returns the input, or the name of the invalid field. */
export function parseExpenseInput(body: unknown): ExpenseInput | string {
  if (typeof body !== "object" || body === null) return "body";
  const { requestId, date, amount, description, source, category, subCategory, allowDuplicate } =
    body as Record<string, unknown>;

  if (typeof requestId !== "string" || !UUID.test(requestId)) return "requestId";
  if (
    date !== undefined &&
    (typeof date !== "string" ||
      !isCalendarDate(date) ||
      date > getJstTodayIsoDate() ||
      date < getImportedHistoryRange().from)
  ) {
    return "date";
  }
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) return "amount";
  if (!isText(description)) return "description";
  if (!isText(source)) return "source";
  if (category !== undefined && !isText(category)) return "category";
  if (subCategory !== undefined && !isText(subCategory)) return "subCategory";
  if ((category === undefined) !== (subCategory === undefined)) return "subCategory";
  if (allowDuplicate !== undefined && typeof allowDuplicate !== "boolean") return "allowDuplicate";

  return {
    requestId,
    date,
    amount,
    description,
    source,
    category,
    subCategory,
    allowDuplicate: allowDuplicate ?? false,
  };
}

// `allowDuplicate` is left out, so that a request rejected as a duplicate can be confirmed.
function hasSameContent(expense: ManualExpense, input: ExpenseInput): boolean {
  return (
    expense.inputDate === (input.date ?? null) &&
    expense.amount === input.amount &&
    expense.description === input.description &&
    expense.source === input.source &&
    expense.category === (input.category ?? null) &&
    expense.subCategory === (input.subCategory ?? null)
  );
}

function toRegistration(expense: ManualExpense): ExpenseRegistration {
  return {
    requestId: expense.requestId,
    date: expense.date,
    status: expense.status === "sending" ? "processing" : expense.status,
    ...(expense.reason && { reason: expense.reason }),
    ...(expense.candidates && { candidates: expense.candidates }),
    category: expense.categoryStatus,
    sync: expense.syncStatus,
  };
}

/**
 * `run` is repeated when the database is busy, so it must be safe to run again. Each attempt opens
 * a connection, because libsql keeps the lock of a failed statement until the connection closes,
 * which would make the crawler's commit fail.
 */
const withDb: WithDb = (run) =>
  retryOnBusy(async () => {
    const opened = await openExistingDb();
    if (!opened) throw new DatabaseUnavailableError();
    try {
      return await run(opened.db);
    } finally {
      opened.close();
    }
  });

/** Closes an attempt that stopped before it could save its result. */
async function settle(db: Db, requestId: string): Promise<void> {
  const expense = await getManualExpense(db, requestId);
  if (!expense) return;
  const { status, previousMfIds, categoryStatus, syncStatus } = expense;

  if (status === "queued" || status === "processing" || status === "sending") {
    await updateManualExpense(
      db,
      requestId,
      previousMfIds
        ? { status: "unknown", reason: "confirmation_failed" }
        : { status: "not_registered", reason: "processing_failed" },
    );
  } else if (status === "registered") {
    await updateManualExpense(db, requestId, {
      categoryStatus: categoryStatus === "pending" ? "failed" : categoryStatus,
      syncStatus: syncStatus === "pending" ? "failed" : syncStatus,
    });
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function report(message: string, err: unknown): void {
  error(message, err);
  captureExceptionOnce(err);
}

export function createManualExpenseService({
  processExpense = processManualExpense,
  acquireLock = () => acquireCrawlerRunLock(EXPENSE_LOCK_SOURCE),
  optionsPath = getExpenseOptionsPath(),
  waitMs = RESPONSE_WAIT_MS,
  pollMs = POLL_MS,
  lockRetryMs = LOCK_RETRY_MS,
  nextItemDelayMs = NEXT_ITEM_DELAY_MS,
} = {}) {
  let tail: Promise<unknown> = Promise.resolve();
  let working = false;
  let requested = false;
  let currentId: string | null = null;

  /** Acceptance is serialized, so that concurrent requests see each other. */
  function serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run);
    tail = result.catch(() => {});
    return result;
  }

  async function findRejection(
    all: readonly ManualExpense[],
    input: ExpenseInput,
    date: string,
  ): Promise<Pick<ManualExpense, "reason" | "candidates"> | null> {
    const options = await readSavedOptions(optionsPath);
    if (options) {
      if (options.sources.filter((source) => source === input.source).length !== 1) {
        return { reason: "unknown_source", candidates: { sources: options.sources } };
      }
      const matches = options.categories.filter(
        (item) => item.category === input.category && item.subCategory === input.subCategory,
      );
      if (input.category && matches.length !== 1) {
        return { reason: "unknown_category", candidates: { categories: options.categories } };
      }
    }

    const duplicated = all.some(
      (other) =>
        other.requestId !== input.requestId &&
        other.status !== "not_registered" &&
        other.date === date &&
        other.amount === input.amount &&
        other.source === input.source &&
        normalizeImportedDescription(other.description) ===
          normalizeImportedDescription(input.description),
    );
    return duplicated && !input.allowDuplicate
      ? { reason: "possible_duplicate", candidates: null }
      : null;
  }

  /** Saves the request, or returns false when its ID already belongs to different content. */
  function accept(input: ExpenseInput): Promise<boolean> {
    return serialize(() =>
      withDb(async (db) => {
        const all = await getManualExpenses(db);
        const existing = all.find((expense) => expense.requestId === input.requestId);
        if (existing && !hasSameContent(existing, input)) return false;
        // The running attempt saves its result before it ends, and would overwrite a new request.
        if (currentId === input.requestId) return true;
        if (existing && existing.status !== "not_registered" && existing.status !== "unknown") {
          return true;
        }

        const date = existing?.date ?? input.date ?? getJstTodayIsoDate();
        // After a possible send, only the Money Forward rows can decide what happens next.
        const rejection = existing?.previousMfIds ? null : await findRejection(all, input, date);
        const state = {
          status: rejection ? ("not_registered" as const) : ("queued" as const),
          reason: rejection?.reason ?? null,
          candidates: rejection?.candidates ?? null,
          allowDuplicate: input.allowDuplicate,
          categoryStatus: "pending" as const,
          syncStatus: "pending" as const,
        };
        if (existing) {
          await updateManualExpense(db, input.requestId, {
            ...state,
            queuedAt: new Date().toISOString(),
          });
        } else {
          await insertManualExpense(db, {
            ...state,
            requestId: input.requestId,
            inputDate: input.date ?? null,
            date,
            amount: input.amount,
            description: input.description,
            source: input.source,
            category: input.category ?? null,
            subCategory: input.subCategory ?? null,
          });
        }
        return true;
      }),
    );
  }

  const nextQueued = () =>
    withDb(async (db) => (await getManualExpenses(db)).find(({ status }) => status === "queued"));

  async function waitForLock() {
    while (true) {
      try {
        return await acquireLock();
      } catch (err) {
        if (!(err instanceof CrawlerAlreadyRunningError)) throw err;
        await sleep(lockRetryMs);
      }
    }
  }

  async function handle(expense: ManualExpense): Promise<void> {
    const { requestId } = expense;
    currentId = requestId;
    try {
      try {
        await withDb((db) =>
          updateManualExpense(db, requestId, { status: "processing", reason: null }),
        );
        await processExpense(withDb, { ...expense, status: "processing" });
      } catch (err) {
        report("Failed to register an expense:", err);
      }
      await withDb((db) => settle(db, requestId));
      const saved = await withDb((db) => getManualExpense(db, requestId));
      if (saved?.syncStatus === "synced") {
        // Not awaited: its retries must not delay the next expense.
        void notifyWebRefresh().catch((err: unknown) =>
          report("Failed to refresh web cache:", err),
        );
      }
    } finally {
      currentId = null;
    }
  }

  async function drain(): Promise<void> {
    while (await nextQueued()) {
      const lock = await waitForLock();
      try {
        const next = await nextQueued();
        if (next) await handle(next);
      } finally {
        await lock.release();
      }
      await sleep(nextItemDelayMs);
    }
  }

  function kick(): void {
    requested = true;
    if (working) return;
    working = true;
    void (async () => {
      try {
        while (requested) {
          requested = false;
          await drain();
        }
      } catch (err) {
        report("Failed to process queued expenses:", err);
        setTimeout(kick, WORKER_RETRY_MS).unref();
      } finally {
        working = false;
      }
    })();
  }

  function get(requestId: string): Promise<ExpenseRegistration | null> {
    return withDb(async (db) => {
      const expense = await getManualExpense(db, requestId);
      if (!expense) return null;
      const { status, syncStatus, mfId } = expense;
      // A later crawler run saves the month when this sync failed.
      if (status === "registered" && syncStatus !== "synced" && currentId !== requestId && mfId) {
        if ((await findExistingTransactionMfIds(db, [mfId])).has(mfId)) {
          await updateManualExpense(db, requestId, { syncStatus: "synced" });
          return toRegistration({ ...expense, syncStatus: "synced" });
        }
      }
      return toRegistration(expense);
    });
  }

  /** Returns "mismatch" when the request ID was used for different content. */
  async function register(input: ExpenseInput): Promise<ExpenseRegistration | "mismatch"> {
    if (!(await accept(input))) return "mismatch";
    kick();

    const deadline = Date.now() + waitMs;
    while (true) {
      const registration = await get(input.requestId);
      if (!registration) throw new Error("The accepted expense disappeared.");
      const finished =
        currentId !== input.requestId &&
        registration.status !== "queued" &&
        registration.status !== "processing";
      if (finished || Date.now() >= deadline) return registration;
      await sleep(pollMs);
    }
  }

  /**
   * Resumes what a stopped server left behind. A send that was interrupted stays unsent until the
   * same request ID asks again.
   */
  async function resume(): Promise<void> {
    await withDb(async (db) => {
      for (const { requestId, status } of await getManualExpenses(db)) {
        if (status === "processing") {
          await updateManualExpense(db, requestId, { status: "queued" });
        } else if (status === "sending") {
          await updateManualExpense(db, requestId, { status: "unknown", reason: "interrupted" });
        } else if (status === "registered") {
          await settle(db, requestId);
        }
      }
    });
    kick();
  }

  return { register, get, resume };
}

export type ManualExpenseService = ReturnType<typeof createManualExpenseService>;
