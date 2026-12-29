import type { CashFlowSummary } from "@mf-dashboard/db/types";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Page } from "playwright";
import { debug } from "../logger.js";
import {
  extractCashFlowFromPage,
  parseCashFlowMonthCsvHref,
  parseCashFlowMonthHeader,
  ensureCurrentCashFlowView,
} from "./cash-flow-history.js";

export { ensureCurrentCashFlowView, isCurrentAccountingPeriod } from "./cash-flow-history.js";
export { parseCashFlowMonthCsvHref, parseCashFlowMonthHeader };

export async function getCashFlow(page: Page): Promise<CashFlowSummary> {
  debug("Getting cash flow from /cf page...");

  await page.goto(mfUrls.cashFlow, { waitUntil: "domcontentloaded" });
  // テーブルが表示されるまで待機
  await page.locator("#cf-detail-table").waitFor({ state: "visible", timeout: 10000 });

  const displayedState = await ensureCurrentCashFlowView(page);
  debug(`Detected month: ${displayedState.month}`);
  return extractCashFlowFromPage(page, displayedState);
}
