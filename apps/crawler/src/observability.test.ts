import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureException: vi.fn<(error: unknown) => void>(),
  initObservabilityIfConfigured: vi.fn<(...args: unknown[]) => undefined>(),
  onUnhandledRejectionIntegration: vi.fn<(...args: unknown[]) => { name: string }>(() => ({
    name: "OnUnhandledRejection",
  })),
}));

vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  onUnhandledRejectionIntegration: mocks.onUnhandledRejectionIntegration,
}));

vi.mock("@fohte/service-kit/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fohte/service-kit/observability")>()),
  captureException: mocks.captureException,
  initObservabilityIfConfigured: mocks.initObservabilityIfConfigured,
}));

const { captureExceptionOnce, initializeObservability, sanitizeSentryEvent } =
  await import("./observability.js");

describe("crawler observability", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("keeps exception types and first lines while removing request contents", () => {
    const cause = new TypeError("cause first line\ncause detail");
    const failure = new Error("failure first line\nat private filename", { cause });
    const exceptions = [failure, failure.cause as Error].map((exception) => ({
      type: exception.name,
      value: exception.message,
      mechanism: { type: "generic", data: { origin: "crawler" } },
      stacktrace: {
        frames: [
          {
            filename: "crawler.js",
            lineno: 42,
            vars: { input: "private data" },
            context_line: "retained source context",
          },
          { filename: "parsed-from-message.js", vars: { input: "private data" } },
        ],
      },
    }));
    const event = {
      breadcrumbs: [{ message: "private console output" }],
      contexts: { runtime: { name: "node" } },
      exception: { values: exceptions },
      extra: { input: "private request body" },
      message: "event first line\nprivate second line",
      request: { data: "private request body" },
      tags: { environment: "test" },
      transaction: "/crawler/run",
      server_name: "crawler.example",
      user: { id: "test-user" },
    } as unknown as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.message).toBe("event first line");
    expect(sanitized.exception?.values?.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: "Error", value: "failure first line" },
      { type: "TypeError", value: "cause first line" },
    ]);
    expect(sanitized.exception?.values?.[0]?.mechanism).toEqual({
      type: "generic",
      data: { origin: "crawler" },
    });
    expect(sanitized.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { filename: "crawler.js", lineno: 42, context_line: "retained source context" },
    ]);
    expect(sanitized.request).toBeUndefined();
    expect(sanitized.extra).toBeUndefined();
    expect(sanitized.breadcrumbs).toEqual([]);
    expect(sanitized.contexts).toBeDefined();
    expect(sanitized.tags).toEqual({ environment: "test" });
    expect(sanitized.transaction).toBe("/crawler/run");
    expect(sanitized.server_name).toBe("crawler.example");
    expect(sanitized.user).toEqual({ id: "test-user" });
  });

  it("clears messages for AI SDK error types", () => {
    const event = {
      message: "private chat content",
      exception: {
        values: [{ type: "AI_NoOutputGeneratedError", value: "private chat content" }],
      },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.message).toBe("");
    expect(sanitized.exception?.values?.[0]).toMatchObject({
      type: "AI_NoOutputGeneratedError",
      value: "",
    });
  });

  it("replaces the default unhandled rejection integration with strict mode", () => {
    vi.stubEnv("SENTRY_DSN", "http://public@127.0.0.1/1");
    vi.stubEnv("SENTRY_ENVIRONMENT", "test");
    initializeObservability();

    const options = mocks.initObservabilityIfConfigured.mock.calls[0]?.[1] as {
      sentryOptions?: {
        integrations?: (integrations: Array<{ name: string }>) => Array<{ name: string }>;
      };
    };
    const defaultIntegrations = [{ name: "OtherIntegration" }, { name: "OnUnhandledRejection" }];
    const resolved = options.sentryOptions?.integrations?.(defaultIntegrations);

    expect(mocks.onUnhandledRejectionIntegration).toHaveBeenCalledWith({ mode: "strict" });
    expect(resolved).toEqual([defaultIntegrations[0], { name: "OnUnhandledRejection" }]);
  });

  it("captures the same exception object once", () => {
    const error = new Error("crawler failure");

    captureExceptionOnce(error);
    captureExceptionOnce(error);

    expect(mocks.captureException).toHaveBeenCalledOnce();
  });
});
