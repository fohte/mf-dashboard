import type { CashFlowItem } from "@mf-dashboard/db/types";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Page } from "playwright";
import { warn } from "./logger.js";
import {
  type CashFlowPeriod,
  ensureCurrentCashFlowView,
  extractCashFlowFromPage,
  moveCashFlowPeriod,
  readDisplayedCashFlowPeriod,
} from "./scrapers/cash-flow-history.js";
import { createGroupScope, NO_GROUP_ID, switchGroup } from "./scrapers/group.js";

interface Expense {
  date: string;
  description: string;
  amount: number;
}

export async function withNoGroup<T>(
  page: Page,
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  const groupScope = await createGroupScope(page);
  if (!groupScope.originalGroup) {
    throw new Error("Could not read the original Money Forward group selection.");
  }

  let result: T;
  try {
    await switchGroup(page, NO_GROUP_ID);
    result = await run();
  } catch (error) {
    try {
      await groupScope[Symbol.asyncDispose]();
    } catch {
      warn(
        `Could not restore the original Money Forward group selection after ${operation} failed.`,
      );
    }
    throw error;
  }

  try {
    await groupScope[Symbol.asyncDispose]();
  } catch {
    throw new Error("Could not restore the original Money Forward group selection.");
  }
  return result;
}

export async function openCurrentCashFlowPage(page: Page): Promise<CashFlowPeriod> {
  await page.goto(mfUrls.cashFlow, { waitUntil: "domcontentloaded" });
  await page.locator("#cf-detail-table").waitFor({ state: "visible", timeout: 10000 });
  await ensureCurrentCashFlowView(page);
  return readDisplayedCashFlowPeriod(page);
}

export async function moveToAccountingPeriod(
  page: Page,
  target: Pick<CashFlowPeriod, "month" | "periodStart" | "periodEnd">,
  currentPeriod?: CashFlowPeriod,
): Promise<CashFlowPeriod> {
  let activePeriod = currentPeriod ?? (await readDisplayedCashFlowPeriod(page));
  let previousDirection: "previous" | "next" | null = null;
  while (activePeriod.month !== target.month) {
    const direction = activePeriod.periodStart > target.periodStart ? "previous" : "next";
    if (previousDirection !== null && direction !== previousDirection) {
      throw new Error(`Could not open Money Forward accounting month ${target.month}.`);
    }
    const nextPeriod = await moveCashFlowPeriod(page, direction);
    if (!nextPeriod) {
      throw new Error(`Could not open Money Forward accounting month ${target.month}.`);
    }
    previousDirection = direction;
    activePeriod = nextPeriod;
  }

  if (
    activePeriod.periodStart !== target.periodStart ||
    activePeriod.periodEnd !== target.periodEnd
  ) {
    throw new Error(
      `Money Forward accounting month ${target.month} changed during transaction import.`,
    );
  }
  return activePeriod;
}

export async function readPeriodItems(page: Page, period: CashFlowPeriod): Promise<CashFlowItem[]> {
  const summary = await extractCashFlowFromPage(page, period);
  if (summary.month !== period.month) {
    throw new Error("Cash flow month changed while reading source payment history.");
  }
  return summary.items;
}

export async function reloadAccountingMonthView(page: Page, period: CashFlowPeriod): Promise<void> {
  const currentPeriod = await openCurrentCashFlowPage(page);
  await moveToAccountingPeriod(page, period, currentPeriod);
}

export async function reloadAccountingMonth(
  page: Page,
  period: CashFlowPeriod,
): Promise<CashFlowItem[]> {
  await reloadAccountingMonthView(page, period);
  return readPeriodItems(page, period);
}

/**
 * Walks back from the current month and leaves the page on the last month visited.
 * Returns only the months containing `entries`, newest first, or null when a date has no
 * accounting month reachable back to `oldestDate`.
 */
export async function locateAccountingPeriods<T extends Pick<Expense, "date">>(
  page: Page,
  entries: readonly T[],
  oldestDate: string,
): Promise<(CashFlowPeriod & { entries: T[]; items: CashFlowItem[] })[] | null> {
  let period = await openCurrentCashFlowPage(page);
  const periods: (CashFlowPeriod & { entries: T[]; items: CashFlowItem[] })[] = [];
  const unmatchedDates = new Set(entries.map((entry) => entry.date));

  while (period.periodEnd >= oldestDate) {
    const periodEntries = entries.filter(
      (entry) => entry.date >= period.periodStart && entry.date <= period.periodEnd,
    );
    if (periodEntries.length > 0) {
      const items = await readPeriodItems(page, period);
      periods.push({ ...period, entries: periodEntries, items });
      for (const entry of periodEntries) unmatchedDates.delete(entry.date);
    }

    if (unmatchedDates.size === 0) break;
    const previous = await moveCashFlowPeriod(page, "previous");
    if (!previous) break;
    period = previous;
  }

  return unmatchedDates.size > 0 ? null : periods;
}

/**
 * Submits the payment form on the displayed cash flow page.
 * `not_sent` guarantees that nothing reached Money Forward; `unconfirmed` means the
 * expense may or may not have been saved (`status` is null when no response was read).
 */
export async function submitExpense(page: Page, expense: Expense, subAccountIdHash: string) {
  let result:
    | { kind: "response"; status: number; ok: boolean }
    | { kind: "invalid_form" }
    | { kind: "missing_csrf" };
  try {
    result = await page.evaluate(
      async ({ date, description, amount, subAccountId }) => {
        const form = document.querySelector<HTMLFormElement>(
          "form#form-user-asset-act[action='/cf/create']",
        );
        if (!form) return { kind: "invalid_form" } as const;
        const csrfToken =
          document.querySelector<HTMLMetaElement>("meta[name='csrf-token']")?.content;
        if (!csrfToken) return { kind: "missing_csrf" } as const;

        const formData = new FormData(form);
        formData.set("user_asset_act[updated_at]", date.replaceAll("-", "/"));
        formData.set("user_asset_act[amount]", String(amount));
        formData.set("user_asset_act[sub_account_id_hash]", subAccountId);
        formData.set("user_asset_act[content]", description);
        formData.set("commit", "保存する");
        const body = new URLSearchParams();
        for (const [name, value] of formData.entries()) {
          if (typeof value === "string") body.append(name, value);
        }

        const response = await fetch(form.getAttribute("action") ?? "/cf/create", {
          method: "POST",
          headers: {
            Accept: "*/*;q=0.5, text/javascript, application/javascript",
            "X-CSRF-Token": csrfToken,
            "X-Requested-With": "XMLHttpRequest",
          },
          body,
          redirect: "manual",
        });
        return { kind: "response", status: response.status, ok: response.ok } as const;
      },
      {
        date: expense.date,
        description: expense.description,
        amount: expense.amount,
        subAccountId: subAccountIdHash,
      },
    );
  } catch {
    return { kind: "unconfirmed", status: null } as const;
  }

  if (result.kind !== "response") return { kind: "not_sent", reason: result.kind } as const;
  if (!result.ok) return { kind: "unconfirmed", status: result.status } as const;
  return { kind: "accepted" } as const;
}

/**
 * Non-transfer expense rows not in `previousIds` with the same date and amount.
 * Content is ignored: Money Forward may rewrite it.
 */
export function findNewExpenseRows(
  previousIds: ReadonlySet<string>,
  items: readonly CashFlowItem[],
  expense: Pick<Expense, "date" | "amount">,
): CashFlowItem[] {
  return items.filter(
    (item) =>
      !previousIds.has(item.mfId) &&
      item.type === "expense" &&
      !item.isTransfer &&
      item.date === expense.date &&
      item.amount === expense.amount,
  );
}
