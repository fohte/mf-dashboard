import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureExceptionOnce: vi.fn<(error: unknown) => void>(),
  initializeObservability: vi.fn<() => void>(),
}));

vi.mock("./observability", () => mocks);

const { onRequestError, register } = await import("../../instrumentation");

describe("web instrumentation", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("initializes and reports request errors in the Node.js runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PUBLIC_STATIC_DEMO_BUILD", "false");
    const error = new Error("server failure");

    await register();
    await (onRequestError as (error: unknown) => Promise<void>)(error);

    expect(mocks.initializeObservability).toHaveBeenCalledOnce();
    expect(mocks.captureExceptionOnce).toHaveBeenCalledOnce();
    expect(mocks.captureExceptionOnce).toHaveBeenCalledWith(error);
  });

  it.each([
    { runtime: "edge", isStaticDemo: false },
    { runtime: "nodejs", isStaticDemo: true },
  ])(
    "skips observability for $runtime runtime and staticDemo=$isStaticDemo",
    async ({ runtime, isStaticDemo }) => {
      vi.stubEnv("NEXT_RUNTIME", runtime);
      vi.stubEnv("NEXT_PUBLIC_STATIC_DEMO_BUILD", String(isStaticDemo));

      await register();
      await (onRequestError as (error: unknown) => Promise<void>)(new Error("server failure"));

      expect(mocks.initializeObservability).not.toHaveBeenCalled();
      expect(mocks.captureExceptionOnce).not.toHaveBeenCalled();
    },
  );
});
