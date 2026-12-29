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

  it("strips request, console, and exception contents from Sentry events", () => {
    const event = {
      breadcrumbs: [{ message: "private console output" }],
      contexts: { request: { body: "private chat content" } },
      exception: {
        values: [
          {
            type: "PrivateError",
            value: "private MCP tool output",
            mechanism: { type: "generic", data: { input: "private mechanism data" } },
            stacktrace: {
              frames: [
                {
                  filename: "server.js",
                  vars: { input: "private tool input" },
                  context_line: "private source context",
                },
              ],
            },
          },
        ],
      },
      extra: { message: "private tool data" },
      culprit: "private request path",
      fingerprint: ["private fingerprint"],
      logentry: { message: "private log message" },
      message: "private error text",
      request: { data: "private request body", headers: { authorization: "secret" } },
      transaction: "/api/chat?message=private",
      transaction_info: { source: "private route source" },
      type: undefined,
      user: { id: "private user" },
    } as unknown as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);
    const serialized = JSON.stringify(sanitized);

    expect(serialized).not.toContain("private");
    expect(sanitized.breadcrumbs).toEqual([]);
    expect(sanitized.exception?.values?.[0]).toMatchObject({
      type: "Error",
      value: "Application error",
      stacktrace: { frames: [{ filename: "server.js" }] },
    });
  });

  it("captures the same exception object once", () => {
    const error = new Error("private error text");

    captureExceptionOnce(error);
    captureExceptionOnce(error);

    expect(mocks.captureException).toHaveBeenCalledOnce();
    expect(mocks.captureException).toHaveBeenCalledWith(error);
  });
});
