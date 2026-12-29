import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, initDb, schema } from "@mf-dashboard/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHttpServer } from "./http.js";
import { captureExceptionOnce } from "./observability.js";

vi.mock("./observability.js", () => ({
  captureExceptionOnce: vi.fn<(error: unknown) => void>(),
  initializeObservability: vi.fn<() => undefined>(),
}));

let directory: string;
let httpServer: ReturnType<typeof createHttpServer>;
let url: URL;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "mcp-http-"));
  const databasePath = join(directory, "test.db");
  await writeFile(databasePath, "");
  vi.stubEnv("DB_PATH", databasePath);

  httpServer = createHttpServer(getDb());
  await once(httpServer.listen(0), "listening");
  url = new URL(`http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`);
});

afterAll(async () => {
  httpServer.close();
  closeDb();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true });
});

async function callTool() {
  const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url));
  const result = await client.callTool({ name: "getLatestMonthlySummary", arguments: {} });
  await client.close();

  return result;
}

describe("createHttpServer", () => {
  it("データがないDBでもtool一覧を返す", async () => {
    const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url));
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });

  it("データがなければtoolエラーを返し、データが入れば再起動せずに結果を返す", async () => {
    const noData = {
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("No data yet") }],
    };

    // No tables yet
    expect(await callTool()).toMatchObject(noData);
    expect(captureExceptionOnce).not.toHaveBeenCalled();

    const db = await initDb();
    expect(await callTool()).toMatchObject(noData);

    const now = new Date().toISOString();
    await db
      .insert(schema.groups)
      .values({ id: "group-a", name: "Group A", isCurrent: true, createdAt: now, updatedAt: now });
    expect((await callTool()).isError).toBeUndefined();
  });

  it.each([
    ["GET", "/mcp", 405],
    ["DELETE", "/mcp", 405],
    ["POST", "/", 404],
  ])("%s %sには%iを返す", async (method, path, status) => {
    const response = await fetch(new URL(path, url), { method });

    expect(response.status).toBe(status);
  });

  it("Origin付きの要求を拒否する", async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { origin: "http://attacker.example.com" },
    });

    expect(response.status).toBe(403);
  });

  it("不正な要求の後も次の要求に応答する", async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: "{",
    });
    expect(response.status).toBe(400);

    const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url));
    await expect(client.ping()).resolves.toEqual({});
    await client.close();
  });

  it("HTTP処理失敗をSentryへ渡して500を返す", async () => {
    const failure = new Error("private request details");
    const failingServer = createHttpServer(getDb(), async () => {
      throw failure;
    });
    await once(failingServer.listen(0), "listening");
    const failingUrl = new URL(
      `/mcp`,
      `http://127.0.0.1:${(failingServer.address() as AddressInfo).port}`,
    );

    try {
      const response = await fetch(failingUrl, { method: "POST" });

      expect(response.status).toBe(500);
      expect(captureExceptionOnce).toHaveBeenCalledWith(failure);
    } finally {
      failingServer.close();
    }
  });
});
