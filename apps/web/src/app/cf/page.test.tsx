import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PLPage, { CFContent } from "./page";

const db = vi.hoisted(() => ({
  getMonthCoverages: vi.fn(),
  listMonthsOfYear: vi.fn((year: string) => [`${year}-01`, `${year}-02`, `${year}-03`]),
  getMonthlySummaries: vi.fn(async () => [
    { month: "2025-03", totalIncome: 0, totalExpense: 0 },
    { month: "2025-02", totalIncome: 0, totalExpense: 0 },
  ]),
}));

vi.mock("@mf-dashboard/db", () => db);
vi.mock("./_components/cf-tabs", () => ({
  CFTabProvider: ({ children }: { children: ReactNode }) => children,
  CFTabSelector: () => null,
  CFTabContent: ({ summaryContent }: { summaryContent: ReactNode }) => summaryContent,
}));
vi.mock("../../components/layout/page-layout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/info/bank-cashflow-forecast", () => ({
  BankCashFlowForecast: () => null,
}));
vi.mock("../../components/info/monthly-income-expense-chart", () => ({
  MonthlyIncomeExpenseChart: () => null,
}));
vi.mock("../../components/info/transaction-stats", () => ({ TransactionStats: () => null }));
vi.mock("../../components/info/transaction-table/transaction-table", () => ({
  TransactionTable: () => null,
}));

afterEach(cleanup);

describe("PLPage", () => {
  it("クエリの tab と year だけを引き継ぎ、groupId は受け付けない", async () => {
    const element = await PLPage({
      params: Promise.resolve({}),
      searchParams: Promise.resolve({ groupId: "group-a", tab: "transactions", year: "2025" }),
    });

    expect(element.props).toEqual({ tab: "transactions", year: "2025" });
  });
});

describe("CFContent", () => {
  it("年の累計に、未取得の月と一部だけ取得済みの月を示す", async () => {
    db.getMonthCoverages.mockResolvedValue([
      { month: "2025-01", coverage: "none" },
      { month: "2025-02", coverage: "partial" },
      { month: "2025-03", coverage: "complete" },
    ]);

    render(await CFContent({}));

    screen.getByText("未取得の月: 1月");
    screen.getByText("一部の日だけ取得済みの月: 2月");
    expect(db.getMonthCoverages).toHaveBeenCalledExactlyOnceWith(
      ["2025-01", "2025-02", "2025-03"],
      undefined,
    );
  });

  it("全ての月を取得済みの年には何も示さない", async () => {
    db.getMonthCoverages.mockResolvedValue([{ month: "2025-01", coverage: "complete" }]);

    render(await CFContent({}));

    expect(screen.queryByText(/取得/)).toBeNull();
  });
});
