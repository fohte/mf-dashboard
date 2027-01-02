import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MonthlyIncomeExpenseChartClient } from "./monthly-income-expense-chart.client";

const chart = vi.hoisted(() => ({ data: [] as Array<Record<string, unknown>> }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
  ComposedChart: ({ data }: { data: Array<Record<string, unknown>> }) => {
    chart.data = data;
    return null;
  },
  Bar: () => null,
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  Legend: () => null,
  ReferenceLine: () => null,
}));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2025-05-15T12:00:00+09:00") });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("MonthlyIncomeExpenseChartClient", () => {
  it("一覧にない月は空け、取得済みで明細がない月は0円にする", () => {
    render(
      <MonthlyIncomeExpenseChartClient
        data={[{ month: "2025-05", totalIncome: 0, totalExpense: 0 }]}
      />,
    );

    const valuesOf = (month: string) => {
      const row = chart.data.find((d) => d.originalMonth === month);
      return [row?.収入, row?.支出, row?.収支];
    };
    expect(valuesOf("2025-04")).toEqual([null, null, null]);
    expect(valuesOf("2025-05")).toEqual([0, -0, 0]);
  });
});
