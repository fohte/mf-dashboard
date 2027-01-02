import { EventEmitter, once } from "node:events";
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
import {
  findUnknownOption,
  getExpenseOptionsPath,
  isFresh,
  readSavedOptions,
} from "./expense-options.js";
import { error } from "./logger.js";
import { processManualExpense, type WithDb } from "./manual-expense-registration.js";
import { captureExceptionOnce } from "./observability.js";
import { isIsoDate } from "./transaction-import/api.js";
import { getImportedHistoryRange } from "./transaction-import/importer.js";
import { normalizeImportedDescription } from "./transaction-import/reconcile.js";
import { notifyWebRefresh } from "./web-refresh.js";

// Below the MCP server's request timeout, so that it receives the unfinished state instead of
// aborting.
const RESPONSE_WAIT_MS = 45 * 1000;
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
      !isIsoDate(date) ||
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
  lockRetryMs = LOCK_RETRY_MS,
  nextItemDelayMs = NEXT_ITEM_DELAY_MS,
} = {}) {
  let tail: Promise<unknown> = Promise.resolve();
  let working = false;
  let requested = false;
  let currentId: string | null = null;
  // Emits the request ID when the worker has finished with it.
  const handled = new EventEmitter();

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
    // Stale options could reject a source added since then; the live form decides in that case.
    const options = await readSavedOptions(optionsPath);
    const unknown = options && isFresh(options) ? findUnknownOption(input, options) : null;
    if (unknown) return unknown;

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
        // "processing" or "sending" without a running attempt means its result was not saved.
        if (existing?.status === "queued" || existing?.status === "registered") {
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
      handled.emit(requestId);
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
      // A request that arrives while a failing run ends is processed by the next iteration.
      while (requested) {
        requested = false;
        try {
          await drain();
        } catch (err) {
          report("Failed to process queued expenses:", err);
          setTimeout(kick, WORKER_RETRY_MS).unref();
        }
      }
      working = false;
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

    const read = async () => {
      const registration = await get(input.requestId);
      if (!registration) throw new Error("The accepted expense disappeared.");
      return registration;
    };
    // Subscribed before the worker starts, so that a quick finish is not missed.
    const done = once(handled, input.requestId, { signal: AbortSignal.timeout(waitMs) }).catch(
      (err: unknown) => {
        if ((err as Error).name !== "AbortError") throw err;
      },
    );
    kick();

    const registration = await read();
    const unfinished =
      currentId === input.requestId ||
      registration.status === "queued" ||
      registration.status === "processing";
    if (!unfinished) return registration;
    await done;
    return read();
  }

  /**
   * Resumes what a stopped server left behind. An interrupted send may have reached Money Forward,
   * so it is not retried until the same request ID asks again.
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
