import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureException: vi.fn<(error: unknown) => void>(),
  initObservabilityIfConfigured: vi.fn<(...args: unknown[]) => undefined>(),
}));

vi.mock("@fohte/service-kit/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fohte/service-kit/observability")>()),
  captureException: mocks.captureException,
  initObservabilityIfConfigured: mocks.initObservabilityIfConfigured,
}));

const { captureExceptionOnce, sanitizeSentryEvent } = await import("./observability");

describe("web observability", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("truncates exception messages to their first line", () => {
    const cause = new TypeError("cause first line\ncause detail");
    const failure = new Error("failure first line\nat private filename", { cause });
    const event = {
      type: undefined,
      message: "event first line\nprivate second line",
      exception: {
        values: [
          { type: failure.name, value: failure.message },
          { type: cause.name, value: cause.message },
        ],
      },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.message).toBe("event first line");
    expect(sanitized.exception?.values?.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: "Error", value: "failure first line" },
      { type: "TypeError", value: "cause first line" },
    ]);
  });

  it("drops stack frames without a line number and strips frame vars", () => {
    const event = {
      type: undefined,
      exception: {
        values: [
          {
            type: "Error",
            value: "server failure",
            stacktrace: {
              frames: [
                {
                  filename: "server.js",
                  lineno: 42,
                  vars: { input: "private data" },
                  context_line: "retained source context",
                },
                { filename: "parsed-from-message.js", vars: { input: "private data" } },
              ],
            },
          },
        ],
      },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { filename: "server.js", lineno: 42, context_line: "retained source context" },
    ]);
  });

  it("removes request, extra, and breadcrumbs", () => {
    const event = {
      type: undefined,
      breadcrumbs: [{ message: "console output" }],
      extra: { request: "request content" },
      request: { data: "request body" },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.request).toBeUndefined();
    expect(sanitized.extra).toBeUndefined();
    expect(sanitized.breadcrumbs).toEqual([]);
  });

  it("preserves mechanism, contexts, tags, transaction, server name, and user", () => {
    const event = {
      type: undefined,
      contexts: { runtime: { name: "node" } },
      exception: {
        values: [
          {
            type: "Error",
            value: "failure",
            mechanism: { type: "generic", data: { origin: "server" } },
          },
        ],
      },
      server_name: "server.example",
      tags: { environment: "test" },
      transaction: "/api/server",
      user: { id: "test-user" },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.contexts).toEqual({ runtime: { name: "node" } });
    expect(sanitized.exception?.values?.[0]?.mechanism).toEqual({
      type: "generic",
      data: { origin: "server" },
    });
    expect(sanitized.tags).toEqual({ environment: "test" });
    expect(sanitized.transaction).toBe("/api/server");
    expect(sanitized.server_name).toBe("server.example");
    expect(sanitized.user).toEqual({ id: "test-user" });
  });

  it("clears every exception message when an AI SDK error appears in the cause chain", () => {
    const cause = new SyntaxError("generated text in cause\ncause detail");
    const failure = new Error("generated text in error\nerror detail", { cause });
    failure.name = "AI_JSONParseError";
    const event = {
      type: undefined,
      message: "generated text in event",
      exception: {
        values: [
          { type: failure.name, value: failure.message },
          { type: cause.name, value: cause.message },
        ],
      },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.message).toBe("");
    expect(sanitized.exception?.values?.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: "AI_JSONParseError", value: "" },
      { type: "SyntaxError", value: "" },
    ]);
  });

  it("captures the same exception object once", () => {
    const error = new Error("server failure");

    captureExceptionOnce(error);
    captureExceptionOnce(error);

    expect(mocks.captureException).toHaveBeenCalledOnce();
    expect(mocks.captureException).toHaveBeenCalledWith(error);
  });
});
