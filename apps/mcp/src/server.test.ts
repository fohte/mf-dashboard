import type { Db } from "@mf-dashboard/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMcpServer, NoCurrentGroupError, startMcpServer } from "./server.js";

const executeFinancialTool = vi.fn<
  ({ month }: { month: string }) => Promise<{ month: string; expense: number }>
>(async ({ month }) => ({ month, expense: 1200 }));
const executeEmptyTool = vi.fn<() => Promise<undefined>>(async () => undefined);
const executeAnalysisTool = vi.fn<() => Promise<{ trend: string }>>(async () => ({
  trend: "stable",
}));
const captureException = vi.hoisted(() => vi.fn<(error: unknown) => void>());
const financialToolGroupIds: string[] = [];

vi.mock("./observability.js", () => ({
  captureExceptionOnce: captureException,
  initializeObservability: vi.fn<() => undefined>(),
}));

vi.mock("@mf-dashboard/analytics/insights/tools", () => ({
  createFinancialTools: (_db: Db, groupId: string) => {
    financialToolGroupIds.push(groupId);

    return {
      getMonthlySummaryByMonth: {
        description: "指定月の収支サマリーを取得",
        inputSchema: z.object({ month: z.string() }),
        execute: executeFinancialTool,
      },
      getLatestMonthlySummary: {
        description: "最新月の収支サマリーを取得",
        inputSchema: z.object({}),
        execute: executeEmptyTool,
      },
    };
  },
}));

vi.mock("@mf-dashboard/analytics/insights/analysis-tools", () => ({
  createAnalysisTools: () => ({
    analyzeMoMTrend: {
      description: "月次収支の前月比トレンドを分析",
      inputSchema: z.object({}),
      execute: executeAnalysisTool,
    },
  }),
}));

function createDbWithCurrentGroup(groupId?: string) {
  let currentGroupId = groupId;
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          get: async () => (currentGroupId ? { id: currentGroupId } : undefined),
        }),
      }),
    }),
  } as unknown as Db;

  return {
    db,
    setCurrentGroup: (nextGroupId?: string) => {
      currentGroupId = nextGroupId;
    },
  };
}

async function connectClient(server: ReturnType<typeof createMcpServer>) {
  const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  return client;
}

afterEach(() => {
  vi.clearAllMocks();
  financialToolGroupIds.length = 0;
});

describe("createMcpServer", () => {
  it("financial toolsとanalysis toolsを公開する", async () => {
    const client = await connectClient(createMcpServer({} as Db, "group-a"));

    const result = await client.listTools();

    expect(result.tools.map(({ name }) => name)).toEqual([
      "getMonthlySummaryByMonth",
      "getLatestMonthlySummary",
      "analyzeMoMTrend",
    ]);
    expect(result.tools.map(({ annotations }) => annotations)).toEqual([
      { readOnlyHint: true, destructiveHint: false },
      { readOnlyHint: true, destructiveHint: false },
      { readOnlyHint: true, destructiveHint: false },
    ]);
    await client.close();
  });

  it("toolの実行失敗をSentryへ渡し、MCPエラーとして返す", async () => {
    const failure = new Error("private tool details");
    executeFinancialTool.mockRejectedValueOnce(failure);
    const { db } = createDbWithCurrentGroup("group-a");
    const client = await connectClient(createMcpServer(db, "group-a"));

    const result = await client.callTool({
      name: "getMonthlySummaryByMonth",
      arguments: { month: "2026-07" },
    });

    expect(result.isError).toBe(true);
    expect(captureException).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledWith(failure);
    await client.close();
  });

  it("toolの実行結果をJSON text contentとして返す", async () => {
    const { db } = createDbWithCurrentGroup("group-a");
    const client = await connectClient(createMcpServer(db, "group-a"));

    const result = await client.callTool({
      name: "getMonthlySummaryByMonth",
      arguments: { month: "2026-08" },
    });

    expect(executeFinancialTool).toHaveBeenCalledWith({ month: "2026-08" });
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({ month: "2026-08", expense: 1200 }, null, 2),
      },
    ]);
    await client.close();
  });

  it("データがないtoolの実行結果をnullとして返す", async () => {
    const { db } = createDbWithCurrentGroup("group-a");
    const client = await connectClient(createMcpServer(db, "group-a"));

    const result = await client.callTool({
      name: "getLatestMonthlySummary",
      arguments: {},
    });

    expect(result.content).toEqual([{ type: "text", text: "null" }]);
    await client.close();
  });

  it("tool callごとに現在グループを再解決する", async () => {
    const { db, setCurrentGroup } = createDbWithCurrentGroup("group-a");
    const client = await connectClient(createMcpServer(db, "group-a"));
    setCurrentGroup("group-b");

    await client.callTool({
      name: "getLatestMonthlySummary",
      arguments: {},
    });

    expect(financialToolGroupIds).toEqual(["group-a", "group-b"]);
    await client.close();
  });

  it("tool call時に現在グループがない場合はエラーを返す", async () => {
    const { db, setCurrentGroup } = createDbWithCurrentGroup("group-a");
    const client = await connectClient(createMcpServer(db, "group-a"));
    setCurrentGroup();

    const result = await client.callTool({
      name: "getLatestMonthlySummary",
      arguments: {},
    });

    expect(result.isError).toBe(true);
    expect(executeEmptyTool).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await client.close();
  });

  it("テーブルがないこと以外のDBエラーはそのまま返す", async () => {
    const error = new Error("query failed", {
      cause: new Error("database disk image is malformed"),
    });
    const db = {
      select: () => {
        throw error;
      },
    } as unknown as Db;
    const client = await connectClient(createMcpServer(db, "group-a"));

    const result = await client.callTool({ name: "getLatestMonthlySummary", arguments: {} });

    expect(result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "query failed" }],
    });
    expect(captureException).toHaveBeenCalledWith(error);
    await client.close();
  });

  it("必須入力がない場合はtoolを実行せずにエラーを返す", async () => {
    const client = await connectClient(createMcpServer({} as Db, "group-a"));

    const result = await client.callTool({
      name: "getMonthlySummaryByMonth",
      arguments: {},
    });

    expect(result.isError).toBe(true);
    expect(executeFinancialTool).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await client.close();
  });
});

describe("startMcpServer", () => {
  it("現在グループがない場合は接続せずに失敗する", async () => {
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    const { db } = createDbWithCurrentGroup();

    await expect(startMcpServer(db, serverTransport)).rejects.toBeInstanceOf(NoCurrentGroupError);
  });
});

describe("getExpenseOptions", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function connectExpenseClient(env: Record<string, string> = {}) {
    vi.stubEnv("CRAWLER_URL", "http://crawler:8766/");
    vi.stubEnv("EXPENSE_API_TOKEN", "expense-token");
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    return connectClient(createMcpServer({} as Db, "group-a"));
  }

  it.each(["CRAWLER_URL", "EXPENSE_API_TOKEN"])("%s がなければ公開しない", async (name) => {
    const client = await connectExpenseClient({ [name]: "" });

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).not.toContain("getExpenseOptions");
    expect(tools.length).toBeGreaterThan(0);
  });

  it("読み取りツールとして公開し、crawler の一覧を返す", async () => {
    const body = { sources: ["なし"], fetchedAt: "2026-01-01T00:00:00.000Z" };
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(body));
    vi.stubGlobal("fetch", fetchMock);
    const client = await connectExpenseClient();

    const { tools } = await client.listTools();
    const result = await client.callTool({ name: "getExpenseOptions" });

    expect(tools.find((tool) => tool.name === "getExpenseOptions")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://crawler:8766/expense-options",
      expect.objectContaining({ headers: { authorization: "Bearer expense-token" } }),
    );
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(body, null, 2) }]);
  });

  it.each([
    [202, "取得中", false],
    [409, "実行中", false],
    [500, "失敗", true],
  ])("HTTP %i は次の行動がわかる文を返す", async (status, text, isError) => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({}, { status })),
    );
    const client = await connectExpenseClient();

    const result = await client.callTool({ name: "getExpenseOptions" });

    expect(result.isError).toBe(isError);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining(text) }]);
  });
});
