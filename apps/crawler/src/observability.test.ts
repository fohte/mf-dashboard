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

describe("crawler observability", () => {
  beforeEach(() => vi.clearAllMocks());

  it("removes request, console, and exception contents from Sentry events", () => {
    const event = {
      breadcrumbs: [{ message: "private console output" }],
      contexts: { request: { body: "private request body" } },
      exception: {
        values: [
          {
            type: "PrivateError",
            value: "private notification details",
            mechanism: { type: "generic", data: { input: "private mechanism data" } },
            stacktrace: {
              frames: [
                {
                  filename: "crawler.js",
                  vars: { input: "private crawler input" },
                  context_line: "private source context",
                },
              ],
            },
          },
        ],
      },
      extra: { output: "private notification output" },
      culprit: "private request path",
      fingerprint: ["private fingerprint"],
      message: "private crawler error",
      request: { data: "private request body" },
      type: undefined,
    } as Parameters<typeof sanitizeSentryEvent>[0];

    const sanitized = sanitizeSentryEvent(event);

    expect(JSON.stringify(sanitized)).not.toContain("private");
    expect(sanitized.breadcrumbs).toEqual([]);
    expect(sanitized.exception?.values?.[0]?.value).toBe("Application error");
  });

  it("captures the same exception object once", () => {
    const error = new Error("crawler failure");

    captureExceptionOnce(error);
    captureExceptionOnce(error);

    expect(mocks.captureException).toHaveBeenCalledOnce();
  });
});
