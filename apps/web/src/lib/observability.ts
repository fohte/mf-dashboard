import {
  captureException as captureSentryException,
  initObservabilityIfConfigured,
  redactEvent,
  type InitObservabilityOptions,
} from "@fohte/service-kit/observability";

type SentryBeforeSend = NonNullable<
  NonNullable<InitObservabilityOptions["sentryOptions"]>["beforeSend"]
>;
type SentryErrorEvent = Parameters<SentryBeforeSend>[0];

const capturedExceptions = new WeakSet<object>();

export function sanitizeSentryEvent(event: SentryErrorEvent): SentryErrorEvent {
  const sanitized = redactEvent(event);
  delete sanitized.request;
  delete sanitized.contexts;
  delete sanitized.extra;
  delete sanitized.tags;
  delete sanitized.user;
  delete sanitized.transaction;
  delete (sanitized as SentryErrorEvent & { transaction_info?: unknown }).transaction_info;
  delete (sanitized as SentryErrorEvent & { culprit?: unknown }).culprit;
  delete sanitized.fingerprint;
  delete sanitized.logger;
  delete sanitized.server_name;
  delete sanitized.threads;
  delete sanitized.logentry;
  delete sanitized.debug_meta;
  sanitized.breadcrumbs = [];
  sanitized.message = "Application error";

  if (sanitized.exception?.values) {
    sanitized.exception = {
      ...sanitized.exception,
      values: sanitized.exception.values.map((exception) => ({
        ...exception,
        type: "Error",
        value: "Application error",
        ...(exception.mechanism
          ? {
              mechanism: {
                type: exception.mechanism.type,
                handled: exception.mechanism.handled,
                synthetic: exception.mechanism.synthetic,
              },
            }
          : {}),
        ...(exception.stacktrace
          ? {
              stacktrace: {
                ...exception.stacktrace,
                frames: exception.stacktrace.frames?.map((frame) => {
                  const sanitizedFrame = { ...frame };
                  delete sanitizedFrame.vars;
                  delete sanitizedFrame.context_line;
                  delete sanitizedFrame.pre_context;
                  delete sanitizedFrame.post_context;
                  delete sanitizedFrame.module_metadata;
                  delete (sanitizedFrame as typeof sanitizedFrame & { data?: unknown }).data;
                  return sanitizedFrame;
                }),
              },
            }
          : {}),
      })),
    };
  }

  return sanitized;
}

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
