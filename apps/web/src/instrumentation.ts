import type { Instrumentation } from "next";

export async function register(): Promise<void> {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PUBLIC_STATIC_DEMO_BUILD === "true"
  ) {
    return;
  }

  const { initializeObservability } = await import("./lib/observability");
  initializeObservability();
}

export const onRequestError: Instrumentation.onRequestError = async (error) => {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PUBLIC_STATIC_DEMO_BUILD === "true"
  ) {
    return;
  }

  const { captureExceptionOnce } = await import("./lib/observability");
  captureExceptionOnce(error);
};
