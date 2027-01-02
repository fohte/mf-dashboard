import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CrawlerAlreadyRunningError, type CrawlerRunState } from "./crawler-run-lock.js";
import {
  DatabaseUnavailableError,
  type ExpenseRegistration,
  type ManualExpenseService,
} from "./manual-expense.js";
import { captureExceptionOnce } from "./observability.js";
import {
  createCrawlerTriggerServer,
  listenCrawlerTriggerServer,
  recordManualRunFailure,
  shouldNotifyCrawlerStateChange,
} from "./server.js";

vi.mock("./observability.js", () => ({
  captureExceptionOnce: vi.fn<() => void>(),
  initializeObservability: vi.fn<() => void>(),
}));

const runningState: CrawlerRunState = {
  running: true,
  pid: 123,
  source: "manual",
  startedAt: "2026-01-01T00:00:00.000Z",
};

const idleState: CrawlerRunState = {
  running: false,
  pid: null,
  source: null,
  startedAt: null,
};

const authorizationHeaders = { authorization: "Bearer refresh-token" };

let server: Server | null = null;
const originalRefreshToken = process.env.REFRESH_TOKEN;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.REFRESH_TOKEN = "refresh-token";
});

afterEach(async () => {
  if (originalRefreshToken === undefined) delete process.env.REFRESH_TOKEN;
  else process.env.REFRESH_TOKEN = originalRefreshToken;
  if (!server) return;

  await new Promise<void>((resolve, reject) => {
    server?.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  server = null;
});

async function listen(testServer: Server): Promise<string> {
  server = testServer;
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("crawler trigger server", () => {
  test.each([
    ["crawler-run-state.json", true],
    ["crawler-run.lock", true],
    ["crawler-run.lock.mutation-pending-run-1", false],
    ["crawler-run.lock.mutation-owner-run-1", false],
    ["unrelated.json", false],
    [undefined, false],
  ])("filters filesystem change %s", (changedFilename, expected) => {
    const watchedFilenames = new Set(["crawler-run-state.json", "crawler-run.lock"]);

    expect(shouldNotifyCrawlerStateChange(changedFilename, watchedFilenames)).toBe(expected);
  });

  test("binds to localhost by default", async () => {
    server = listenCrawlerTriggerServer(0);
    await once(server, "listening");

    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  test("terminal state の保存失敗を detached run へ再送出しない", async () => {
    const progress = {
      finish: vi.fn<() => Promise<void>>().mockRejectedValue(new Error("disk full")),
    } as unknown as Parameters<typeof recordManualRunFailure>[0];

    await expect(recordManualRunFailure(progress)).resolves.toBeUndefined();
    expect(progress.finish).toHaveBeenCalledWith("failed");
    expect(captureExceptionOnce).toHaveBeenCalledOnce();
  });

  test("returns crawler status", async () => {
    const baseUrl = await listen(createCrawlerTriggerServer({ getState: async () => idleState }));

    const res = await fetch(`${baseUrl}/status`, { headers: authorizationHeaders });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(idleState);
  });

  test.each(["/status", "/events"])("rejects unauthenticated reads from %s", async (path) => {
    const getState = vi.fn<() => Promise<CrawlerRunState>>(async () => idleState);
    const baseUrl = await listen(createCrawlerTriggerServer({ getState }));

    const res = await fetch(`${baseUrl}${path}`);

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "unauthorized" });
    expect(getState).not.toHaveBeenCalled();
  });

  test.each(["/status", "/events"])("rejects reads with an invalid token from %s", async (path) => {
    const getState = vi.fn<() => Promise<CrawlerRunState>>(async () => idleState);
    const baseUrl = await listen(createCrawlerTriggerServer({ getState }));

    const res = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: "Bearer invalid-token" },
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "unauthorized" });
    expect(getState).not.toHaveBeenCalled();
  });

  test("streams crawler state changes and releases the watcher on disconnect", async () => {
    let state = idleState;
    let notifyChange = () => {};
    const stopWatching = vi.fn<() => void>();
    const baseUrl = await listen(
      createCrawlerTriggerServer({
        getState: async () => state,
        watchState: async (onChange) => {
          notifyChange = onChange;
          return stopWatching;
        },
      }),
    );

    const res = await fetch(`${baseUrl}/events`, { headers: authorizationHeaders });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    await expect(reader.read()).resolves.toMatchObject({
      value: expect.any(Uint8Array),
      done: false,
    });

    state = runningState;
    notifyChange();
    const update = await reader.read();
    expect(decoder.decode(update.value)).toContain(JSON.stringify(runningState));

    await reader.cancel();
    await vi.waitFor(() => expect(stopWatching).toHaveBeenCalledTimes(1));
  });

  test("releases a watcher that finishes setup after the client disconnects", async () => {
    let finishWatching: ((stop: () => void) => void) | undefined;
    const stopWatching = vi.fn<() => void>();
    const watcherSetup = new Promise<() => void>((resolve) => {
      finishWatching = resolve;
    });
    let markSetupStarted: (() => void) | undefined;
    const setupStarted = new Promise<void>((resolve) => {
      markSetupStarted = resolve;
    });
    const baseUrl = await listen(
      createCrawlerTriggerServer({
        getState: async () => idleState,
        watchState: async () => {
          markSetupStarted?.();
          return watcherSetup;
        },
      }),
    );
    const controller = new AbortController();

    const request = fetch(`${baseUrl}/events`, {
      headers: authorizationHeaders,
      signal: controller.signal,
    });
    await setupStarted;
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    finishWatching?.(stopWatching);

    await vi.waitFor(() => expect(stopWatching).toHaveBeenCalledTimes(1));
  });

  test("closes the SSE stream when its filesystem watcher fails", async () => {
    let reportWatcherError: ((err: Error) => void) | undefined;
    const stopWatching = vi.fn<() => void>();
    const baseUrl = await listen(
      createCrawlerTriggerServer({
        getState: async () => idleState,
        watchState: async (_onChange, onError) => {
          reportWatcherError = onError;
          return stopWatching;
        },
      }),
    );

    const res = await fetch(`${baseUrl}/events`, { headers: authorizationHeaders });
    const reader = res.body!.getReader();
    await reader.read();
    const error = new Error("watch failed");
    reportWatcherError?.(error);

    await vi.waitFor(() => expect(stopWatching).toHaveBeenCalledTimes(1));
    expect(captureExceptionOnce).toHaveBeenCalledWith(error);
  });

  test("starts a manual run", async () => {
    const startRun = vi.fn<() => Promise<CrawlerRunState>>(async () => runningState);
    const baseUrl = await listen(createCrawlerTriggerServer({ startRun }));

    const res = await fetch(`${baseUrl}/runs`, {
      method: "POST",
      headers: authorizationHeaders,
    });

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toEqual(runningState);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  test("returns conflict when a run is already active", async () => {
    const startRun = vi.fn<() => Promise<CrawlerRunState>>(async () => {
      throw new CrawlerAlreadyRunningError(runningState);
    });
    const baseUrl = await listen(createCrawlerTriggerServer({ startRun }));

    const res = await fetch(`${baseUrl}/runs`, {
      method: "POST",
      headers: authorizationHeaders,
    });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual(runningState);
    expect(captureExceptionOnce).not.toHaveBeenCalled();
  });

  test("rejects a manual run without the shared token", async () => {
    const startRun = vi.fn<() => Promise<CrawlerRunState>>(async () => runningState);
    const baseUrl = await listen(createCrawlerTriggerServer({ startRun }));

    const res = await fetch(`${baseUrl}/runs`, { method: "POST" });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "unauthorized" });
    expect(startRun).not.toHaveBeenCalled();
  });
});

describe("GET /expense-options", () => {
  const originalExpenseToken = process.env.EXPENSE_API_TOKEN;
  const options = { sources: ["なし"], categories: [], fetchedAt: "2026-01-01T00:00:00.000Z" };

  beforeEach(() => {
    process.env.EXPENSE_API_TOKEN = "expense-token";
  });

  afterEach(() => {
    if (originalExpenseToken === undefined) delete process.env.EXPENSE_API_TOKEN;
    else process.env.EXPENSE_API_TOKEN = originalExpenseToken;
  });

  async function request(
    getExpenseOptions: () => Promise<typeof options | "processing">,
    token = "expense-token",
  ) {
    const baseUrl = await listen(createCrawlerTriggerServer({ getExpenseOptions }));
    const response = await fetch(`${baseUrl}/expense-options`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: await response.json() };
  }

  test.each([
    ["options", async () => options, 200, options],
    ["processing", async () => "processing" as const, 202, { status: "processing" }],
    [
      "crawler running",
      async () => {
        throw new CrawlerAlreadyRunningError(runningState);
      },
      409,
      { status: "crawler_running" },
    ],
  ])("responds with %s", async (_name, getExpenseOptions, status, body) => {
    await expect(request(getExpenseOptions)).resolves.toEqual({ status, body });
  });

  test.each([
    ["the refresh token", "expense-token", "refresh-token"],
    ["any token while unset", undefined, "expense-token"],
    ["an empty token while empty", "", ""],
  ])("rejects %s", async (_name, expected, supplied) => {
    if (expected === undefined) delete process.env.EXPENSE_API_TOKEN;
    else process.env.EXPENSE_API_TOKEN = expected;
    const getExpenseOptions = vi.fn<() => Promise<typeof options>>(async () => options);

    await expect(request(getExpenseOptions, supplied)).resolves.toMatchObject({ status: 401 });
    expect(getExpenseOptions).not.toHaveBeenCalled();
  });
});

describe("expense registration endpoints", () => {
  const originalExpenseToken = process.env.EXPENSE_API_TOKEN;
  const requestId = "00000000-0000-4000-8000-000000000001";
  const body = { requestId, amount: 500, description: "Example Store", source: "なし" };
  const registration: ExpenseRegistration = {
    requestId,
    date: "2026-01-01",
    status: "registered",
    category: "applied",
    sync: "synced",
  };

  beforeEach(() => {
    process.env.EXPENSE_API_TOKEN = "expense-token";
  });

  afterEach(() => {
    if (originalExpenseToken === undefined) delete process.env.EXPENSE_API_TOKEN;
    else process.env.EXPENSE_API_TOKEN = originalExpenseToken;
  });

  async function request(
    result: ExpenseRegistration | "mismatch" | null | Error,
    { method = "POST", path = "/expenses", token = "expense-token", payload = body as object } = {},
  ) {
    const handle = async () => {
      if (result instanceof Error) throw result;
      return result;
    };
    const expenses = {
      register: vi.fn<ManualExpenseService["register"]>(handle as ManualExpenseService["register"]),
      get: vi.fn<ManualExpenseService["get"]>(handle as ManualExpenseService["get"]),
      resume: vi.fn<ManualExpenseService["resume"]>(),
    };
    const baseUrl = await listen(createCrawlerTriggerServer({ expenses }));
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(method === "POST" && { body: JSON.stringify(payload) }),
    });
    return { status: response.status, body: await response.json(), expenses };
  }

  test.each([
    ["a finished registration", registration, 200],
    ["a queued registration", { ...registration, status: "queued" as const }, 202],
    ["a registration being synced", { ...registration, sync: "pending" as const }, 202],
  ])("responds to %s", async (_name, result, status) => {
    await expect(request(result)).resolves.toMatchObject({ status, body: result });
  });

  test.each([
    ["a request ID used for other content", "mismatch" as const, 409, "request_mismatch"],
    ["a missing database", new DatabaseUnavailableError(), 503, "database_unavailable"],
  ])("rejects %s", async (_name, result, status, error) => {
    await expect(request(result)).resolves.toMatchObject({ status, body: { error } });
  });

  test("names the invalid field without registering", async () => {
    const response = await request(registration, { payload: { ...body, amount: 0 } });

    expect(response).toMatchObject({
      status: 400,
      body: { error: "invalid_request", field: "amount" },
    });
    expect(response.expenses.register).not.toHaveBeenCalled();
  });

  test.each([
    ["POST", "/expenses"],
    ["GET", `/expenses/${requestId}`],
  ])("accepts only the expense token for %s %s", async (method, path) => {
    const response = await request(registration, { method, path, token: "refresh-token" });

    expect(response.status).toBe(401);
    expect(response.expenses.register).not.toHaveBeenCalled();
    expect(response.expenses.get).not.toHaveBeenCalled();
  });

  test.each([
    [registration, 200],
    [null, 404],
  ])("reads a registration by request ID: %#", async (result, status) => {
    const response = await request(result, { method: "GET", path: `/expenses/${requestId}` });

    expect(response.status).toBe(status);
    expect(response.expenses.get).toHaveBeenCalledWith(requestId);
  });
});
