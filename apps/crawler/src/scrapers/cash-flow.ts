import type { CashFlowSummary } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { debug } from "../logger.js";
import {
  extractCashFlowFromPage,
  openCashFlowPage,
  parseCashFlowMonthCsvHref,
  parseCashFlowMonthHeader,
  ensureCurrentCashFlowView,
} from "./cash-flow-history.js";

export { parseCashFlowMonthCsvHref, parseCashFlowMonthHeader };

export async function getCashFlow(page: Page): Promise<CashFlowSummary> {
  debug("Getting cash flow from /cf page...");

  await openCashFlowPage(page);

  const displayedState = await ensureCurrentCashFlowView(page);
  debug(`Detected month: ${displayedState.month}`);
  return extractCashFlowFromPage(page, displayedState);
}
