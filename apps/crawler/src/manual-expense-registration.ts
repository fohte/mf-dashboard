import { type Db, schema } from "@mf-dashboard/db";
import { getImportedPaymentMappings } from "@mf-dashboard/db/repository/imported-payments";
import {
  getManualExpenses,
  type ManualExpense,
  updateManualExpense,
} from "@mf-dashboard/db/repository/manual-expenses";
import { saveScrapedDataBatch } from "@mf-dashboard/db/repository/save-scraped-data";
import { registerCashFlowRefetchMonth } from "@mf-dashboard/db/repository/transactions";
import type { CashFlowItem } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { categorizeCashFlowMonth } from "./category-decision/categorize-cash-flow.js";
import { loadCategoryDecisionConfig } from "./category-decision/config.js";
import type { CategoryCandidate } from "./category-decision/types.js";
import { toGroupCashFlowPeriod } from "./crawler-phases.js";
import {
  findUnknownOption,
  toSourceName,
  withLoggedInPage,
  withRestoredGroup,
} from "./expense-options.js";
import {
  findNewExpenseRows,
  locateAccountingPeriods,
  reloadAccountingMonth,
  reloadAccountingMonthView,
  submitExpense,
} from "./expense-registration.js";
import { getCsrfToken, updateTransactionCategory } from "./hooks/helpers.js";
import { warn } from "./logger.js";
import { type CashFlowPeriod, extractCashFlowFromPage } from "./scrapers/cash-flow-history.js";
import { scrapeCategoryCandidates } from "./scrapers/category-candidates.js";
import { getAllGroups, isNoGroup, NO_GROUP_ID, switchGroup } from "./scrapers/group.js";
import { getImportedHistoryRange } from "./transaction-import/importer.js";
import { readSpendingSourceOptions } from "./transaction-import/money-forward.js";
import { isMatchingImportedExpense } from "./transaction-import/reconcile.js";
import { normalizeAccountName } from "./transaction-import/transfer.js";

const DEADLINE_MS = 5 * 60 * 1000;

/** Runs `run` on the database, again on a new connection while the database is busy. */
export type WithDb = <T>(run: (db: Db) => Promise<T>) => Promise<T>;

/**
 * Registers one record and saves every step on it. It may throw at any point; the saved
 * `previousMfIds` then tells whether the expense may have reached Money Forward.
 */
export async function processManualExpense(
  withDb: WithDb,
  expense: ManualExpense,
  { deadlineMs = DEADLINE_MS, restoreMs }: { deadlineMs?: number; restoreMs?: number } = {},
): Promise<void> {
  let active = true;
  // An operation that outlived its deadline must not change the record or the database.
  const assertActive = () => {
    if (!active) throw new Error("The expense operation was abandoned.");
  };
  const write: WithDb = (run) =>
    withDb(async (db) => {
      assertActive();
      return run(db);
    });
  try {
    await withLoggedInPage(deadlineMs, "Registering the expense timed out.", (page, deadline) => {
      deadline.catch(() => {
        active = false;
      });
      return withRestoredGroup(
        page,
        (workPage) => register(workPage, expense, write, assertActive),
        { deadline, restoreMs },
      );
    });
  } finally {
    active = false;
  }
}

async function register(
  page: Page,
  expense: ManualExpense,
  write: WithDb,
  assertActive: () => void,
): Promise<void> {
  const { requestId } = expense;
  const update = (patch: Parameters<typeof updateManualExpense>[2]) =>
    write((db) => updateManualExpense(db, requestId, patch));
  // While true, a failure cannot prove that nothing was saved.
  let mayHaveSent = expense.previousMfIds !== null;
  const reject = (reason: string, candidates: ManualExpense["candidates"] = null) => {
    const status = mayHaveSent ? "unknown" : "not_registered";
    warn(`Expense registration did not complete (status: ${status}, reason: ${reason}).`);
    return update(
      mayHaveSent ? { status, reason } : { status, reason, candidates, previousMfIds: null },
    );
  };

  await switchGroup(page, NO_GROUP_ID);
  const categories = expense.category
    ? (await scrapeCategoryCandidates(page)).filter(({ isIncome }) => !isIncome)
    : [];
  const [period] =
    (await locateAccountingPeriods(page, [expense], getImportedHistoryRange().from)) ?? [];
  if (!period) return reject("month_unavailable");

  const others = await write(getManualExpenses);
  const imported = await write(getImportedPaymentMappings);
  const registeredIds = others.flatMap((other) =>
    other.requestId === requestId ? [] : (other.mfId ?? []),
  );
  const importedIds = new Set(
    imported.flatMap((mapping) => mapping.moneyForwardTransactionId ?? []),
  );
  // Rows that another registration or an imported payment already owns.
  const claimed = new Set([...registeredIds, ...importedIds]);
  // Looked up before the recovery below, which can complete the registration.
  const category = categories.find(
    (candidate) =>
      candidate.largeCategoryName === expense.category &&
      candidate.middleCategoryName === expense.subCategory,
  );
  // Whether a new row can be taken for an unconfirmed send. A row under another account name may
  // be someone else's, so it is not taken, even though the same account could be written differently.
  const isOwnRow = (item: CashFlowItem) =>
    isMatchingImportedExpense(item, expense) &&
    (!item.accountName ||
      normalizeAccountName(item.accountName) === normalizeAccountName(expense.source));

  if (expense.previousMfIds) {
    if (process.env.DRY_RUN === "true") return reject("dry_run");
    // The import can take the row of an unconfirmed send, so such a row still forbids sending.
    const unseen = findNewExpenseRows(
      new Set([...expense.previousMfIds, ...registeredIds]),
      period.items,
      expense,
    );
    const rows = unseen.filter((item) => !importedIds.has(item.mfId));
    const [row] = rows;
    if (rows.length === 1 && row && isOwnRow(row)) {
      return complete(row.mfId, period);
    }
    if (unseen.length > 0) return reject("ambiguous_existing_rows");
    mayHaveSent = false;
  } else if (
    !expense.allowDuplicate &&
    period.items.some((item) => isMatchingImportedExpense(item, expense))
  ) {
    return reject("possible_duplicate");
  }

  const options = (await readSpendingSourceOptions(page)).map(({ label, value }) => ({
    name: toSourceName(label),
    value,
  }));
  const unknown = findUnknownOption(expense, {
    sources: options.map(({ name }) => name),
    categories: categories.map(({ largeCategoryName, middleCategoryName }) => ({
      category: largeCategoryName,
      subCategory: middleCategoryName,
    })),
  });
  if (unknown) return reject(unknown.reason, unknown.candidates);
  const source = options.find(({ name }) => name === expense.source)!;
  if (process.env.DRY_RUN === "true") return reject("dry_run");

  const previousMfIds = findNewExpenseRows(new Set(), period.items, expense).map(
    ({ mfId }) => mfId,
  );
  await write((db) => registerCashFlowRefetchMonth(db, period.month));
  await update({ status: "sending", previousMfIds });
  assertActive();

  const result = await submitExpense(page, expense, source.value);
  if (result.kind === "not_sent") return reject("not_sent");
  mayHaveSent = true;

  const rows = findNewExpenseRows(
    new Set([...previousMfIds, ...claimed]),
    await reloadAccountingMonth(page, period),
    expense,
  );
  const [row] = rows;
  if (rows.length !== 1 || !row || (result.kind === "unconfirmed" && !isOwnRow(row))) {
    return reject("confirmation_failed");
  }
  return complete(row.mfId, period);

  async function complete(mfId: string, period: CashFlowPeriod): Promise<void> {
    await update({ status: "registered", mfId, reason: null, candidates: null });

    const applied =
      category !== undefined && (await applyCategory(page, mfId, category, assertActive));
    if (expense.category) await update({ categoryStatus: applied ? "applied" : "failed" });

    const decided = await syncMonth(page, write, period, mfId, {
      categoryRequested: expense.category !== null,
      appliedCategory: applied ? category : undefined,
    });
    await update({
      ...(!expense.category && { categoryStatus: decided ? "applied" : "skipped" }),
      syncStatus: "synced",
    });
  }
}

async function applyCategory(
  page: Page,
  mfId: string,
  category: CategoryCandidate,
  assertActive: () => void,
): Promise<boolean> {
  try {
    const csrfToken = await getCsrfToken(page);
    if (!csrfToken) {
      warn("Failed to set the category of a registered expense (missing CSRF token).");
      return false;
    }
    assertActive();
    const { ok, status } = await updateTransactionCategory(page, csrfToken, mfId, category);
    if (!ok) warn(`Failed to set the category of a registered expense (status: ${status}).`);
    return ok;
  } catch {
    warn("Failed to set the category of a registered expense.");
    return false;
  }
}

/**
 * Saves only the month of the registered row, including each group's view of it. Returns whether
 * the category decision changed that row's category.
 */
async function syncMonth(
  page: Page,
  write: WithDb,
  period: CashFlowPeriod,
  mfId: string,
  {
    categoryRequested,
    appliedCategory,
  }: { categoryRequested: boolean; appliedCategory: CategoryCandidate | undefined },
): Promise<boolean> {
  const summary = await extractCashFlowFromPage(page, period);
  const ours = summary.items.find((item) => item.mfId === mfId);
  if (!ours) throw new Error("The registered expense is missing from its accounting month.");
  // The page was not reloaded after the category update, so it still shows the old category.
  if (appliedCategory) {
    ours.category = appliedCategory.largeCategoryName;
    ours.subCategory = appliedCategory.middleCategoryName;
  }
  const others = summary.items.filter((item) => item.mfId !== mfId);
  // `ours` goes first, so that the LLM call limit cannot leave it undecided.
  let items = [ours, ...others];

  const { config } = await loadCategoryDecisionConfig(undefined, warn);
  if (config) {
    const decided = await write((db) =>
      categorizeCashFlowMonth({
        page,
        db,
        cashFlow: { ...summary, items: categoryRequested ? others : items },
        config,
        usage: { llmCallsUsed: 0 },
      }),
    );
    items = categoryRequested ? [ours, ...decided.items] : decided.items;
  }

  const noGroupMonth = { ...summary, items };
  const savedGroupIds = new Set(
    (await write((db) => db.select({ id: schema.groups.id }).from(schema.groups).all())).map(
      ({ id }) => id,
    ),
  );
  const groupCashFlowPeriods: ReturnType<typeof toGroupCashFlowPeriod>[] = [];
  const groups = await getAllGroups(page);
  // Saving the month drops every group period, so an unreadable group list must not reach it.
  if (groups.length === 0 && [...savedGroupIds].some((id) => !isNoGroup(id))) {
    throw new Error("The group list could not be read.");
  }
  for (const { id } of groups) {
    // A group that the crawler has not saved yet cannot own a period.
    if (isNoGroup(id) || !savedGroupIds.has(id)) continue;
    await switchGroup(page, id);
    await reloadAccountingMonthView(page, period);
    const groupCashFlow = await extractCashFlowFromPage(page, period);
    groupCashFlowPeriods.push(toGroupCashFlowPeriod(id, period.month, groupCashFlow, noGroupMonth));
  }

  await write((db) =>
    saveScrapedDataBatch(db, {
      groupOnlyData: [],
      historyMonths: [
        {
          month: period.month,
          items,
          dateRange: { from: period.periodStart, to: period.periodEnd },
          isComplete: summary.isComplete,
        },
      ],
      groupCashFlowPeriods,
    }),
  );
  return items.find((item) => item.mfId === mfId)?.category !== ours.category;
}
