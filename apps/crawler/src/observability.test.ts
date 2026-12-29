import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requireFromApplication = createRequire(import.meta.url);
const requireFromServiceKit = createRequire(
  requireFromApplication.resolve("@fohte/service-kit/package.json"),
);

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

  it("uses the same Sentry SDK version as service-kit", () => {
    const applicationVersion = requireFromApplication("@sentry/node/package.json").version;
    const serviceKitVersion = requireFromServiceKit("@sentry/node/package.json").version;

    expect(applicationVersion).toBe(serviceKitVersion);
  });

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
            value: "crawler failure",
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
          },
        ],
      },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { filename: "crawler.js", lineno: 42, context_line: "retained source context" },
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
            mechanism: { type: "generic", data: { origin: "crawler" } },
          },
        ],
      },
      server_name: "crawler.example",
      tags: { environment: "test" },
      transaction: "/crawler/run",
      user: { id: "test-user" },
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(sanitized.contexts).toEqual({ runtime: { name: "node" } });
    expect(sanitized.exception?.values?.[0]?.mechanism).toEqual({
      type: "generic",
      data: { origin: "crawler" },
    });
    expect(sanitized.tags).toEqual({ environment: "test" });
    expect(sanitized.transaction).toBe("/crawler/run");
    expect(sanitized.server_name).toBe("crawler.example");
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
