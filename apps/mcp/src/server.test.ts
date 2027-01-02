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

function connectExpenseClient(env: Record<string, string> = {}) {
  vi.stubEnv("CRAWLER_URL", "http://crawler:8766/");
  vi.stubEnv("EXPENSE_API_TOKEN", "expense-token");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return connectClient(createMcpServer({} as Db, "group-a"));
}

describe("getExpenseOptions", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(["CRAWLER_URL", "EXPENSE_API_TOKEN"])("%s がなければ公開しない", async (name) => {
    const client = await connectExpenseClient({ [name]: "" });

    const { tools } = await client.listTools();

    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain("getExpenseOptions");
    expect(names).not.toContain("registerExpense");
    expect(names).not.toContain("getExpenseRegistration");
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

describe("expense registration", () => {
  const requestId = "00000000-0000-4000-8000-000000000001";
  const input = {
    requestId,
    date: "2026-01-02",
    amount: 1234,
    description: "テスト支出",
    source: "テスト財布",
    category: "食費",
    subCategory: "食料品",
  };
  const registration = {
    requestId,
    date: "2026-01-02",
    status: "registered",
    category: "applied",
    sync: "synced",
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function call(
    name: "registerExpense" | "getExpenseRegistration",
    respond: () => Promise<Response>,
  ) {
    const fetchMock = vi.fn<typeof fetch>(respond);
    vi.stubGlobal("fetch", fetchMock);
    const client = await connectExpenseClient();
    const result = await client.callTool({
      name,
      arguments: name === "registerExpense" ? input : { requestId },
    });
    const [content] = result.content as { text: string }[];
    return { fetchMock, isError: result.isError, text: content!.text };
  }

  it("書き込みと読み取りの annotation を付けて公開する", async () => {
    const client = await connectExpenseClient();

    const { tools } = await client.listTools();
    const annotations = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));

    expect(annotations.registerExpense).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(annotations.getExpenseRegistration).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
  });

  it("入力と認証ヘッダーを crawler へ送り、応答をそのまま返す", async () => {
    const { fetchMock, text, isError } = await call("registerExpense", async () =>
      Response.json(registration),
    );

    expect(fetchMock).toHaveBeenCalledWith("http://crawler:8766/expenses", {
      method: "POST",
      headers: { authorization: "Bearer expense-token", "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: expect.any(AbortSignal),
    });
    expect(isError).toBe(false);
    expect(text).toContain(JSON.stringify(registration, null, 2));
  });

  it("重複を確認済みの登録は allowDuplicate を crawler へ送る", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(registration));
    vi.stubGlobal("fetch", fetchMock);
    const client = await connectExpenseClient();

    await client.callTool({
      name: "registerExpense",
      arguments: { ...input, allowDuplicate: true },
    });

    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      ...input,
      allowDuplicate: true,
    });
  });

  it("requestId の状態を取得する", async () => {
    const { fetchMock, text } = await call("getExpenseRegistration", async () =>
      Response.json(registration),
    );

    expect(fetchMock).toHaveBeenCalledWith(`http://crawler:8766/expenses/${requestId}`, {
      headers: { authorization: "Bearer expense-token" },
      signal: expect.any(AbortSignal),
    });
    expect(text).toContain(JSON.stringify(registration, null, 2));
  });

  it.each([
    [{ status: "queued" }, "crawler の実行が終わるまで"],
    [{ status: "processing" }, "10 分たっても"],
    [{ status: "registered", sync: "failed" }, "次の定期実行で反映"],
    [{ status: "registered", category: "failed" }, "画面で設定する"],
    [{ status: "unknown", reason: "confirmation_failed" }, "それでも unknown なら"],
    [{ status: "not_registered", reason: "possible_duplicate" }, "allowDuplicate: true"],
    [{ status: "not_registered", reason: "unknown_source" }, "新しい requestId"],
    [{ status: "not_registered", reason: "unknown_category" }, "新しい requestId"],
    [{ status: "not_registered", reason: "month_unavailable" }, "日付を直す場合は新しい requestId"],
    [{ status: "not_registered", reason: "dry_run" }, "再試行しても変わらない"],
    [{ status: "not_registered", reason: "not_sent" }, "再試行できます"],
  ])("%o は次の行動がわかる文を添える", async (state, expected) => {
    const { text, isError } = await call("registerExpense", async () =>
      Response.json({ ...registration, ...state }, { status: 202 }),
    );

    expect(isError).toBe(false);
    expect(text).toContain(expected);
  });

  it.each([
    ["applied", "登録し直さないでください。SQLite への同期は終わっていない"],
    ["failed", "登録し直さないでください。SQLite への同期は終わっていない"],
    ["pending", "カテゴリの設定と SQLite への同期は終わっていない"],
  ])("同期が未完了で category が %s なら、未完了の処理だけを伝える", async (category, expected) => {
    const { text } = await call("registerExpense", async () =>
      Response.json({ ...registration, category, sync: "pending" }, { status: 202 }),
    );

    expect(text).toContain(expected);
  });

  it.each([
    [400, { error: "invalid_request", field: "date" }, "不正な項目: date)。値を推測で変えず"],
    [409, { error: "request_mismatch" }, "今回の内容は受け付けていません"],
  ])("HTTP %i は理由を返す", async (status, body, expected) => {
    const { text, isError } = await call("registerExpense", async () =>
      Response.json(body, { status }),
    );

    expect(isError).toBe(true);
    expect(text).toContain(expected);
  });

  it.each([
    ["打ち切り", async () => Promise.reject(new DOMException("timeout", "TimeoutError"))],
    ["通信の切断", async () => Promise.reject(new TypeError("fetch failed"))],
    ["500", async () => Response.json({}, { status: 500 })],
    ["503", async () => Response.json({}, { status: 503 })],
    ["壊れた応答", async () => new Response("{")],
  ])("%s は再送せず、状態の確認を促す", async (_, respond) => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { fetchMock, text, isError } = await call("registerExpense", respond);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(isError).toBe(true);
    expect(text).toContain("同じ requestId で getExpenseRegistration");
    expect(text).toContain("新しい requestId で登録し直さないでください");
  });

  it("受け付けられていない requestId は再登録できると返す", async () => {
    const { text, isError } = await call("getExpenseRegistration", async () =>
      Response.json({ error: "not found" }, { status: 404 }),
    );

    expect(isError).toBe(false);
    expect(text).toContain("同じ requestId で registerExpense");
  });

  it("状態を取得できなければエラーを返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { text, isError } = await call("getExpenseRegistration", async () =>
      Response.json({}, { status: 503 }),
    );

    expect(isError).toBe(true);
    expect(text).toContain("確認できませんでした");
  });

  it("ログと Sentry に支出の内容やトークンを出さない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await call("registerExpense", async () => {
      throw new TypeError(`${JSON.stringify(input)} Bearer expense-token`);
    });

    const message = "Expense API request failed (TypeError).";
    expect(log.mock.calls).toEqual([[message]]);
    expect(captureException.mock.calls).toEqual([[new Error(message)]]);
    expect(captureException.mock.calls[0]![0]).not.toHaveProperty("cause");
  });
});
