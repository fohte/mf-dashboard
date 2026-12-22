import { NoObjectGeneratedError, simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { generateCategoryDecisionWithLLM } from "./categorization.js";
import { generateInsights } from "./insights/generator.js";

const mockState = vi.hoisted(() => ({
  model: undefined as any,
  financialTools: {} as any,
  analysisTools: {} as any,
}));

vi.mock("./config.js", () => ({
  getModel: () => mockState.model,
  isLLMEnabled: () => true,
}));

vi.mock("./insights/tools.js", () => ({
  createFinancialTools: () => mockState.financialTools,
}));

vi.mock("./insights/analysis-tools.js", () => ({
  createAnalysisTools: () => mockState.analysisTools,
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
    mockState.model = undefined;
    mockState.financialTools = {};
    mockState.analysisTools = {};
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

  test("category generation propagates structured output validation failures", async () => {
    const usage = {
      inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 1, text: 1, reasoning: undefined },
    };
    mockState.model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "text-a" },
            { type: "text-delta", id: "text-a", delta: "{}" },
            { type: "text-end", id: "text-a" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ],
        }),
      }),
    });

    await expect(
      generateCategoryDecisionWithLLM({ transaction, candidates }),
    ).rejects.toBeInstanceOf(NoObjectGeneratedError);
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

  test("insight generation streams a tool call, text, and structured output", async () => {
    let toolExecuted = false;
    mockState.financialTools = {
      getFinancialMetrics: tool({
        description: "Read the test metrics",
        inputSchema: z.object({}),
        execute: async () => {
          toolExecuted = true;
          return "test metrics";
        },
      }),
    };

    const usage = {
      inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 4, text: 4, reasoning: undefined },
    };
    const toolCallChunks = [
      { type: "stream-start", warnings: [] },
      {
        type: "tool-call",
        toolCallId: "call-a",
        toolName: "getFinancialMetrics",
        input: "{}",
      },
      { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
    ];
    const textChunks = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "text-a" },
      { type: "text-delta", id: "text-a", delta: "analysis memo" },
      { type: "text-end", id: "text-a" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
    ];
    const structuredOutputChunks = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "text-b" },
      {
        type: "text-delta",
        id: "text-b",
        delta:
          '{"summary":"summary","savingsInsight":"savings","investmentInsight":"investment","spendingInsight":"spending","balanceInsight":"balance","liabilityInsight":"liability"}',
      },
      { type: "text-end", id: "text-b" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
    ];
    const chunksByStep = [toolCallChunks, textChunks, structuredOutputChunks];
    let streamCalls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({ chunks: chunksByStep[streamCalls++] as any[] }),
      }),
    });
    mockState.model = model;

    const result = await generateInsights({} as any, "group-a");

    expect(result).toEqual({
      summary: "summary",
      savingsInsight: "savings",
      investmentInsight: "investment",
      spendingInsight: "spending",
      balanceInsight: "balance",
      liabilityInsight: "liability",
    });
    expect(model.doStreamCalls).toHaveLength(3);
    expect(streamCalls).toBe(3);
    expect(toolExecuted).toBe(true);
  });
});
