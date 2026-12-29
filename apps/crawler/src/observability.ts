import {
  captureException as captureSentryException,
  initObservabilityIfConfigured,
  redactEvent,
  type InitObservabilityOptions,
} from "@fohte/service-kit/observability";
import { onUnhandledRejectionIntegration } from "@sentry/node";

type SentryBeforeSend = NonNullable<
  NonNullable<InitObservabilityOptions["sentryOptions"]>["beforeSend"]
>;
type SentryErrorEvent = Parameters<SentryBeforeSend>[0];

const capturedExceptions = new WeakSet<object>();

export function initializeObservability() {
  const env = {
    ...process.env,
    SENTRY_DSN: process.env.SENTRY_DSN,
    SENTRY_ENVIRONMENT: process.env.SENTRY_ENVIRONMENT,
    SENTRY_RELEASE: process.env.SENTRY_RELEASE,
  };

  return initObservabilityIfConfigured(env, {
    sentryOptions: {
      beforeBreadcrumb: () => null,
      beforeSend: sanitizeSentryEvent,
      integrations: (integrations) => [
        ...integrations.filter((integration) => integration.name !== "OnUnhandledRejection"),
        onUnhandledRejectionIntegration({ mode: "strict" }),
      ],
      sendDefaultPii: false,
    },
  });
}

export function captureExceptionOnce(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    const reference = error as object;
    if (capturedExceptions.has(reference)) return;
    capturedExceptions.add(reference);
  }

  captureSentryException(error);
}

export function sanitizeSentryEvent(event: SentryErrorEvent): SentryErrorEvent {
  const sanitized = redactEvent(event);
  delete sanitized.request;
  delete sanitized.extra;
  sanitized.breadcrumbs = [];

  if (sanitized.exception?.values) {
    sanitized.exception = {
      ...sanitized.exception,
      values: sanitized.exception.values.map((exception) => {
        const isAiError = exception.type?.startsWith("AI_") ?? false;
        return {
          ...exception,
          value: isAiError ? "" : firstLine(exception.value),
          ...(exception.stacktrace
            ? {
                stacktrace: {
                  ...exception.stacktrace,
                  frames: exception.stacktrace.frames
                    ?.filter((frame) => typeof frame.lineno === "number")
                    .map(({ vars: _vars, ...frame }) => frame),
                },
              }
            : {}),
        };
      }),
    };
  }

  if (sanitized.message !== undefined) {
    sanitized.message = sanitized.exception?.values?.[0]?.type?.startsWith("AI_")
      ? ""
      : firstLine(sanitized.message);
  }

  return sanitized;
}

function firstLine(value: string | undefined): string | undefined {
  return value?.split(/\r\n|\n|\r/, 1)[0];
}
