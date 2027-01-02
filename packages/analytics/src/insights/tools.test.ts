import { getJstYearMonthKey } from "@mf-dashboard/date-utils";
import { describe, it, expect, vi } from "vitest";
import { createFinancialTools } from "./tools";

type AnyMock = (...args: any[]) => any;

vi.mock("@mf-dashboard/db", () => ({
  getAccountsWithAssets: vi.fn<AnyMock>(() => [{ id: 1, name: "Account A" }]),
  getAccountsGroupedByCategory: vi.fn<AnyMock>(() => []),
  getTransactionsByMonth: vi.fn<AnyMock>(() => []),
  getTransactionsByAccountId: vi.fn<AnyMock>(() => []),
  getHoldingsWithLatestValues: vi.fn<AnyMock>(() => []),
  getHoldingsWithDailyChange: vi.fn<AnyMock>(() => []),
  getHoldingsByAccountId: vi.fn<AnyMock>(() => []),
  getMonthlySummaries: vi.fn<AnyMock>(() => []),
  getMonthlySummaryByMonth: vi.fn<AnyMock>(() => undefined),
  getMonthlyCategoryTotals: vi.fn<AnyMock>(() => []),
  getExpenseByFixedVariable: vi.fn<AnyMock>(() => ({ fixed: [], variable: [] })),
  getAvailableMonths: vi.fn<AnyMock>(() => []),
  getYearToDateSummary: vi.fn<AnyMock>(() => ({
    year: 2025,
    totalIncome: 0,
    totalExpense: 0,
    balance: 0,
    monthCount: 0,
  })),
  getLatestMonthlySummary: vi.fn<AnyMock>(() => undefined),
  getAssetBreakdownByCategory: vi.fn<AnyMock>(() => []),
  getLiabilityBreakdownByCategory: vi.fn<AnyMock>(() => []),
  getAssetHistory: vi.fn<AnyMock>(() => []),
  getAssetHistoryWithCategories: vi.fn<AnyMock>(() => []),
  getLatestTotalAssets: vi.fn<AnyMock>(() => 5000000),
  getDailyAssetChange: vi.fn<AnyMock>(() => null),
  getCategoryChangesForPeriod: vi.fn<AnyMock>(() => null),
  getFinancialMetrics: vi.fn<AnyMock>(() => null),
  getLatestAnalytics: vi.fn<AnyMock>(() => null),
  generateMonthRange: vi.fn<AnyMock>(() => ["2025-03", "2025-02", "2025-01"]),
  listMonthsOfYear: vi.fn<AnyMock>(() => ["2025-01", "2025-02"]),
  getMonthCoverages: vi.fn<AnyMock>((months: string[]) =>
    months.map((month) => ({ month, coverage: month === "2025-02" ? "none" : "complete" })),
  ),
}));

const {
  getAccountsWithAssets,
  getTransactionsByMonth,
  getTransactionsByAccountId,
  getHoldingsByAccountId,
  getMonthlySummaries,
  getAssetHistory,
  getAssetHistoryWithCategories,
  getYearToDateSummary,
  getCategoryChangesForPeriod,
  getLatestAnalytics,
  getAvailableMonths,
  generateMonthRange,
  listMonthsOfYear,
} = await import("@mf-dashboard/db");

const mockDb = {} as any;
const groupId = "test-group";
const execOpts = {
  toolCallId: "test",
  messages: [],
  abortSignal: undefined as any,
  context: {} as any,
};

describe("createFinancialTools", () => {
  it("should return all 23 tools", () => {
    const tools = createFinancialTools(mockDb, groupId);
    expect(Object.keys(tools)).toHaveLength(23);
  });

  it("should have descriptions and inputSchema for each tool", () => {
    const tools = createFinancialTools(mockDb, groupId);
    for (const [, t] of Object.entries(tools)) {
      expect(t).toHaveProperty("description");
      expect(t).toHaveProperty("inputSchema");
      expect((t as any).description).toBeTruthy();
    }
  });

  it("should pass groupId and db to parameterless tools", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getAccountsWithAssets.execute!({}, execOpts);
    expect(getAccountsWithAssets).toHaveBeenCalledWith(groupId, mockDb);
  });

  it("should pass month parameter to getTransactionsByMonth", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getTransactionsByMonth.execute!({ month: "2025-01" }, execOpts);
    expect(getTransactionsByMonth).toHaveBeenCalledWith("2025-01", groupId, mockDb);
  });

  it("should pass limit to getMonthlySummaries", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getMonthlySummaries.execute!({ limit: 6 }, execOpts);
    expect(getMonthlySummaries).toHaveBeenCalledWith({ limit: 6, groupId }, mockDb);
  });

  it("should pass limit to getAssetHistory", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getAssetHistory.execute!({ limit: 30 }, execOpts);
    expect(getAssetHistory).toHaveBeenCalledWith({ limit: 30, groupId }, mockDb);
  });

  it("should pass year to getYearToDateSummary", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getYearToDateSummary.execute!({ year: 2024 }, execOpts);
    expect(getYearToDateSummary).toHaveBeenCalledWith({ year: 2024, groupId }, mockDb);
  });

  it("should pass period to getCategoryChangesForPeriod", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getCategoryChangesForPeriod.execute!({ period: "weekly" }, execOpts);
    expect(getCategoryChangesForPeriod).toHaveBeenCalledWith("weekly", groupId, mockDb);
  });

  it("should pass accountId to getHoldingsByAccountId", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getHoldingsByAccountId.execute!({ accountId: 42 }, execOpts);
    expect(getHoldingsByAccountId).toHaveBeenCalledWith(42, groupId, mockDb);
  });

  it("should pass accountId to getTransactionsByAccountId", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getTransactionsByAccountId.execute!({ accountId: 7 }, execOpts);
    expect(getTransactionsByAccountId).toHaveBeenCalledWith(7, groupId, mockDb);
  });

  it("should pass limit to getAssetHistoryWithCategories", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getAssetHistoryWithCategories.execute!({ limit: 10 }, execOpts);
    expect(getAssetHistoryWithCategories).toHaveBeenCalledWith({ limit: 10, groupId }, mockDb);
  });

  it("should call getLatestAnalytics with no extra params", async () => {
    const tools = createFinancialTools(mockDb, groupId);
    await tools.getLatestAnalytics.execute!({}, execOpts);
    expect(getLatestAnalytics).toHaveBeenCalledWith(groupId, mockDb);
  });
});

describe("fetch coverage in responses", () => {
  const tools = createFinancialTools(mockDb, groupId);

  it.each([
    ["getTransactionsByMonth", { transactions: [] }],
    ["getMonthlySummaryByMonth", { summary: undefined }],
    ["getMonthlyCategoryTotals", { categoryTotals: [] }],
    ["getExpenseByFixedVariable", { fixed: [], variable: [] }],
  ] as const)("%s returns the month and its coverage", async (name, result) => {
    const response = await tools[name].execute!({ month: "2025-02" }, execOpts);
    expect(response).toEqual({ month: "2025-02", coverage: "none", ...result });
  });

  it("getYearToDateSummary lists the months that are not complete", async () => {
    const response = await tools.getYearToDateSummary.execute!({}, execOpts);
    expect(response).toMatchObject({
      year: 2025,
      incompleteMonths: [{ month: "2025-02", coverage: "none" }],
    });
    expect(listMonthsOfYear).toHaveBeenCalledWith(2025);
  });

  it("getAvailableMonths lists incomplete months since the oldest listed month", async () => {
    const months = [
      { month: "2025-03", coverage: "complete" },
      { month: "2025-01", coverage: "complete" },
    ] as const;
    vi.mocked(getAvailableMonths).mockResolvedValueOnce([...months]);
    const response = await tools.getAvailableMonths.execute!({}, execOpts);
    expect(response).toEqual({
      months,
      incompleteMonths: [{ month: "2025-02", coverage: "none" }],
    });
    expect(generateMonthRange).toHaveBeenLastCalledWith("2025-01", getJstYearMonthKey());
  });

  it("getAvailableMonths returns empty lists without transactions", async () => {
    vi.mocked(generateMonthRange).mockClear();
    const response = await tools.getAvailableMonths.execute!({}, execOpts);
    expect(response).toEqual({ months: [], incompleteMonths: [] });
    expect(generateMonthRange).not.toHaveBeenCalled();
  });
});
