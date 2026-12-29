import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureException: vi.fn<(error: unknown) => void>(),
  initObservabilityIfConfigured: vi.fn<(...args: unknown[]) => undefined>(),
}));

vi.mock("@fohte/service-kit/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fohte/service-kit/observability")>()),
  captureException: mocks.captureException,
  initObservabilityIfConfigured: mocks.initObservabilityIfConfigured,
}));

const { captureExceptionOnce, sanitizeSentryEvent } = await import("./observability.js");

describe("MCP observability", () => {
  beforeEach(() => vi.clearAllMocks());

  it("removes request, console, and tool contents from Sentry events", () => {
    const event = {
      breadcrumbs: [{ message: "private console output" }],
      contexts: { tool: { input: "private tool input", output: "private tool output" } },
      exception: {
        values: [
          {
            type: "PrivateError",
            value: "private exception",
            mechanism: { type: "generic", data: { input: "private mechanism data" } },
          },
        ],
      },
      extra: { input: "private input" },
      culprit: "private request path",
      fingerprint: ["private fingerprint"],
      logentry: { message: "private log message" },
      message: "private error text",
      request: { data: "private request body" },
      type: undefined,
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(JSON.stringify(sanitized)).not.toContain("private");
    expect(sanitized.breadcrumbs).toEqual([]);
    expect(sanitized.exception?.values?.[0]).toMatchObject({
      type: "Error",
      value: "Application error",
    });
  });

  it("captures the same exception object once", () => {
    const error = new Error("tool failure");

    captureExceptionOnce(error);
    captureExceptionOnce(error);

    expect(mocks.captureException).toHaveBeenCalledOnce();
  });
});
