import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CFMonthContent } from "./page";

const db = vi.hoisted(() => ({
  getMonthCoverages: vi.fn(),
  getMonthlySummaryByMonth: vi.fn(async () => ({ totalIncome: 0, totalExpense: 0 })),
}));

vi.mock("@mf-dashboard/db", () => db);
vi.mock("../../../components/layout/page-layout", () => ({
  PageLayout: ({
    title,
    options,
    children,
  }: {
    title: string;
    options: ReactNode;
    children: ReactNode;
  }) => (
    <>
      <h1>{title}</h1>
      {options}
      {children}
    </>
  ),
}));
vi.mock("../../../components/layout/month-selector", () => ({
  MonthSelector: () => <p>month selector</p>,
}));
vi.mock("../../../components/info/sankey-diagram", () => ({
  SankeyDiagram: () => <p>sankey</p>,
}));
vi.mock("../../../components/info/category-breakdown/category-breakdown", () => ({
  CategoryBreakdown: () => null,
}));
vi.mock("../../../components/info/daily-spending-heatmap", () => ({
  DailySpendingHeatmap: () => null,
}));
vi.mock("../../../components/info/fixed-variable-breakdown", () => ({
  FixedVariableBreakdown: () => null,
}));
vi.mock("../../../components/info/transaction-table/transaction-table", () => ({
  TransactionTable: () => null,
}));

afterEach(cleanup);

const unfetched = "この月の取引履歴はまだ取得していません";
const partial = "この月は一部の日の取引履歴だけを取得済みです";

async function renderMonth(month: string, coverage: string) {
  db.getMonthCoverages.mockResolvedValue([{ month, coverage }]);
  render(await CFMonthContent({ month }));
}

describe("CFMonthContent", () => {
  it.each([
    { coverage: "none", showsSummary: false, unfetchedCount: 1, partialCount: 0 },
    { coverage: "partial", showsSummary: true, unfetchedCount: 0, partialCount: 1 },
    { coverage: "complete", showsSummary: true, unfetchedCount: 0, partialCount: 0 },
  ])(
    "取得状況が $coverage の月の表示を切り替える",
    async ({ coverage, showsSummary, unfetchedCount, partialCount }) => {
      await renderMonth("2025-04", coverage);

      screen.getByText("month selector");
      expect(screen.queryByText("sankey") !== null).toBe(showsSummary);
      expect(screen.queryAllByText(unfetched)).toHaveLength(unfetchedCount);
      expect(screen.queryAllByText(partial)).toHaveLength(partialCount);
    },
  );

  it("静的エクスポートの仮の月でも例外にならない", async () => {
    await renderMonth("_", "none");

    expect(screen.getByRole("heading").textContent).toBe("収支");
  });
});
