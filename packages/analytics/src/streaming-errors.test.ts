import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { generateCategoryDecisionWithLLM } from "./categorization.js";
import { generateInsights } from "./insights/generator.js";

const mockState = vi.hoisted(() => ({ model: undefined as any }));

vi.mock("./config.js", () => ({
  getModel: () => mockState.model,
  isLLMEnabled: () => true,
}));

vi.mock("./insights/tools.js", () => ({
  createFinancialTools: () => ({}),
}));

vi.mock("./insights/analysis-tools.js", () => ({
  createAnalysisTools: () => ({}),
}));

const transaction = {
  date: "2026-01-01",
  amount: 100,
  type: "expense" as const,
  description: "Test transaction",
};

const candidates = [
  {
    largeCategoryId: "large-a",
    largeCategoryName: "Category A",
    middleCategoryId: "middle-a",
    middleCategoryName: "Subcategory A",
    isIncome: false,
  },
];

describe("streamText provider errors", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("category generation propagates the provider error without logging it", async () => {
    const error = new Error("provider request failed");
    mockState.model = new MockLanguageModelV4({
      doStream: async () => {
        throw error;
      },
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(generateCategoryDecisionWithLLM({ transaction, candidates })).rejects.toBe(error);
    expect(consoleError).not.toHaveBeenCalled();
  });

  test("insight generation propagates a stage 1 provider error", async () => {
    const error = new Error("provider request failed");
    mockState.model = new MockLanguageModelV4({
      doStream: async () => {
        throw error;
      },
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(generateInsights({} as any, "group-a")).rejects.toBe(error);
    expect(consoleError).not.toHaveBeenCalled();
  });
});
