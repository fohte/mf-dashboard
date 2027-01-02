import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MonthlyBalanceCard } from "./monthly-balance-card";

const db = vi.hoisted(() => ({
  getLatestMonthlySummary: vi.fn(),
  getTransactionsByMonth: vi.fn(async () => []),
}));

vi.mock("@mf-dashboard/db", () => db);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2025-05-01T00:00:00+09:00") });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("MonthlyBalanceCard", () => {
  it.each([
    { month: "2025-05", emptyCount: 0 },
    { month: "2025-04", emptyCount: 1 },
  ])("今月が 2025-05 で最新の月が $month のときの表示", async ({ month, emptyCount }) => {
    db.getLatestMonthlySummary.mockResolvedValue({
      month,
      totalIncome: 0,
      totalExpense: 0,
      netIncome: 0,
    });

    render(await MonthlyBalanceCard({}));

    expect(screen.queryAllByText("データがありません")).toHaveLength(emptyCount);
  });
});
