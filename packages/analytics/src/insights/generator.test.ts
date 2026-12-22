import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type AnyMock = (...args: any[]) => any;

const mockStreamText = vi.fn<AnyMock>();

vi.mock("ai", () => ({
  streamText: (...args: any[]) => mockStreamText(...args),
  Output: {
    object: vi.fn<AnyMock>(({ schema }: any) => ({ type: "object", schema })),
  },
  stepCountIs: vi.fn<AnyMock>((n: number) => ({ type: "stepCount", count: n })),
  tool: vi.fn<AnyMock>((def: any) => def),
}));

vi.mock("../config.js", () => ({
  getModel: vi.fn<AnyMock>(() => "mock-model"),
}));

vi.mock("./tools.js", () => ({
  createFinancialTools: vi.fn<AnyMock>(() => ({ dbTool1: {}, dbTool2: {} })),
}));

vi.mock("./analysis-tools.js", () => ({
  createAnalysisTools: vi.fn<AnyMock>(() => ({ analysisTool1: {}, analysisTool2: {} })),
}));

const { generateInsights } = await import("./generator");
const { createFinancialTools } = await import("./tools.js");
const { createAnalysisTools } = await import("./analysis-tools.js");

const mockDb = {} as any;
const groupId = "test-group";

const validOutput = {
  summary: "summary",
  savingsInsight: "savings",
  investmentInsight: "investment",
  spendingInsight: "spending",
  balanceInsight: "balance",
  liabilityInsight: "liability",
};

function mockStage1Result(text: string, toolCalls: string[] = []) {
  return {
    text: Promise.resolve(text),
    steps: Promise.resolve(
      toolCalls.length > 0 ? [{ toolCalls: toolCalls.map((name) => ({ toolName: name })) }] : [],
    ),
  };
}

function mockStage2Result(output: any) {
  return {
    output: Promise.resolve(output),
    steps: Promise.resolve([{ toolCalls: [] }]),
  };
}

describe("generateInsights", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should call createFinancialTools and createAnalysisTools with db and groupId", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("analysis memo", ["getFinancialMetrics"]))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);
    expect(createFinancialTools).toHaveBeenCalledWith(mockDb, groupId);
    expect(createAnalysisTools).toHaveBeenCalledWith(mockDb, groupId);
  });

  it("should call streamText twice (2-stage)", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("analysis memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);
    expect(mockStreamText).toHaveBeenCalledTimes(2);
  });

  it("should pass both dbTools and analysisTools to Stage 1", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    const stage1Args = mockStreamText.mock.calls[0][0];
    expect(stage1Args.tools).toEqual({
      dbTool1: {},
      dbTool2: {},
      analysisTool1: {},
      analysisTool2: {},
    });
    expect(stage1Args).toHaveProperty("stopWhen");
    expect(stage1Args.stopWhen).toEqual({ type: "stepCount", count: 10 });
    expect(stage1Args).toHaveProperty("system");
  });

  it("should pass Stage 1 memo in Stage 2 prompt", async () => {
    const memo = "Detailed financial analysis memo content";
    mockStreamText
      .mockReturnValueOnce(mockStage1Result(memo))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    const stage2Args = mockStreamText.mock.calls[1][0];
    expect(stage2Args.prompt).toContain(memo);
  });

  it("should not pass tools to Stage 2", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    const stage2Args = mockStreamText.mock.calls[1][0];
    expect(stage2Args.tools).toBeUndefined();
  });

  it("should pass output schema to Stage 2", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    const stage2Args = mockStreamText.mock.calls[1][0];
    expect(stage2Args).toHaveProperty("output");
    expect(stage2Args).toHaveProperty("system");
  });

  it("should request concise insights without template labels", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    const stage2Args = mockStreamText.mock.calls[1][0];
    expect(stage2Args.system).toContain("最初の1文で、その分野で最も重要な結論");
    expect(stage2Args.system).toContain("見出しやラベルを一切付けず");
    expect(stage2Args.system).toContain("短い語句＋コロン");
    expect(stage2Args.system).toContain("網羅性より重要度を優先する");
    expect(stage2Args.system).toContain("行動を変えるべき場合だけ");
    expect(stage2Args.system).toContain("重要性の高い事実だけを伝える");
    expect(stage2Args.system).toContain("推測、一般論、定型的な助言は書かない");
    expect(stage2Args.system).toContain("大きな変化はない");
    expect(stage2Args.system).toContain("改善効果の数値を作ること");
  });

  it("should use JST date context across UTC year boundary", async () => {
    vi.useFakeTimers({ now: new Date("2025-12-31T15:00:00.000Z") });
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    const stage1Args = mockStreamText.mock.calls[0][0];
    expect(stage1Args.prompt).toContain("今日は2026-01-01です");
    expect(stage1Args.system).toContain("今日は2026-01-01です");
    expect(stage1Args.system).toContain("当月2026-01");
    expect(stage1Args.system).toContain("最新の確定月は**2025-12**");
    expect(stage1Args.system).toContain("2025-12は2025-11比");
  });

  it("should return structured insights from Stage 2 output", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    const result = await generateInsights(mockDb, groupId);
    expect(result).toEqual(validOutput);
  });

  it("should remove leading labels from every generated insight", async () => {
    const labeledOutput = {
      summary: "結論：家計は安定しています。要点：支出も横ばいです。補足（例：臨時収入）です。",
      savingsInsight: "最重要結論：予備資金は十分です。",
      investmentInsight: "評価: 分散されています。",
      spendingInsight: "比較事実：支出は前月比で減少しました。",
      balanceInsight: "収支：黒字を維持しています。",
      liabilityInsight: "アクション：追加対応は不要です。",
    };
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(labeledOutput));

    const result = await generateInsights(mockDb, groupId);

    expect(result).toEqual({
      summary: "家計は安定しています。支出も横ばいです。補足（例、臨時収入）です。",
      savingsInsight: "予備資金は十分です。",
      investmentInsight: "分散されています。",
      spendingInsight: "支出は前月比で減少しました。",
      balanceInsight: "黒字を維持しています。",
      liabilityInsight: "追加対応は不要です。",
    });
  });

  it("should preserve substantive text surrounding colons", async () => {
    const output = {
      ...validOutput,
      summary: "1月の収支は収入：50万円、支出：30万円です。",
      savingsInsight: "総資産に対する現金と投資の比率は2:3です。",
    };
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(output));

    const result = await generateInsights(mockDb, groupId);

    expect(result.summary).toBe("1月の収支は収入、50万円、支出、30万円です。");
    expect(result.savingsInsight).toBe("総資産に対する現金と投資の比率は2、3です。");
  });

  it("should remove labels after line breaks and indentation", async () => {
    const output = {
      ...validOutput,
      summary: "結論：家計は安定しています。\n  要点：支出も横ばいです。",
    };
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(output));

    const result = await generateInsights(mockDb, groupId);

    expect(result.summary).toBe("家計は安定しています。\n  支出も横ばいです。");
  });

  it("should throw when Stage 2 output is null", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(null));

    await expect(generateInsights(mockDb, groupId)).rejects.toThrow(
      "LLM did not produce structured output",
    );
  });

  it("should throw when Stage 2 output is undefined", async () => {
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(undefined));

    await expect(generateInsights(mockDb, groupId)).rejects.toThrow(
      "LLM did not produce structured output",
    );
  });

  it("should propagate Stage 1 stream errors and skip Stage 2", async () => {
    const error = new Error("structured output failed");
    mockStreamText.mockImplementationOnce((options) => {
      options.onError({ error });
      return mockStage1Result("", ["getFinancialMetrics"]);
    });

    await expect(generateInsights(mockDb, groupId)).rejects.toBe(error);
    expect(mockStreamText).toHaveBeenCalledTimes(1);
  });

  it("should propagate Stage 2 stream errors", async () => {
    const error = new Error("structured output failed");
    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockImplementationOnce((options) => {
        options.onError({ error });
        return mockStage2Result(validOutput);
      });

    await expect(generateInsights(mockDb, groupId)).rejects.toBe(error);
  });

  it("should log Stage 1 and Stage 2 info", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockStreamText
      .mockReturnValueOnce({
        text: Promise.resolve("memo"),
        steps: Promise.resolve([
          { toolCalls: [{ toolName: "getFinancialMetrics" }] },
          { toolCalls: [{ toolName: "analyzeMoMTrend" }] },
        ]),
      })
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    expect(consoleSpy).toHaveBeenCalledWith(
      "[analytics] Stage 1 - Steps: 2, Tool calls: getFinancialMetrics, analyzeMoMTrend",
    );
    expect(consoleSpy).toHaveBeenCalledWith("[analytics] Stage 2 - Steps: 1");
    consoleSpy.mockRestore();
  });

  it("should log 'none' when Stage 1 has no tool calls", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockStreamText
      .mockReturnValueOnce(mockStage1Result("memo"))
      .mockReturnValueOnce(mockStage2Result(validOutput));

    await generateInsights(mockDb, groupId);

    expect(consoleSpy).toHaveBeenCalledWith("[analytics] Stage 1 - Steps: 0, Tool calls: none");
    consoleSpy.mockRestore();
  });
});
