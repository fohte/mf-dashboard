export interface PaseliTransaction {
  id: number;
  date: string;
  kind: "charge" | "payment";
  description: string;
  amount: number;
}

export type PaseliCrawlResult =
  | { status: "disabled" }
  | { status: "ready"; transactions: PaseliTransaction[] }
  | { status: "failed"; transactions: PaseliTransaction[]; errorMessage: string };

interface PaseliApiOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

const CRAWL_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 1000;

function makeUrl(baseUrl: string, path: string): URL {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path, normalizedBase);
}

async function request(
  fetcher: typeof fetch,
  url: URL,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<Response> {
  const controller = timeoutMs === undefined ? null : new AbortController();
  const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetcher(url, controller ? { ...init, signal: controller.signal } : init);
  } catch {
    throw new Error("Could not reach the crawlers API.");
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error("The crawlers API returned an invalid response.");
  }
}

function getErrorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const error = body.error;
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

function getCrawlFailureMessage(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const error = body.error;
  if (typeof error !== "object" || error === null || !("message" in error)) return null;
  return typeof error.message === "string" ? error.message : null;
}

function getRunId(body: unknown, conflict: boolean): string | number | null {
  if (typeof body !== "object" || body === null) return null;
  const candidate = conflict && "error" in body ? body.error : body;
  if (typeof candidate !== "object" || candidate === null) return null;
  const key = conflict ? "activeRunId" : "runId";
  const record = candidate as Record<string, unknown>;
  const runId = record[key];
  if (
    (typeof runId === "string" && runId.length > 0) ||
    (typeof runId === "number" && Number.isSafeInteger(runId) && runId > 0)
  ) {
    return runId;
  }
  return null;
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseTransactions(body: unknown): PaseliTransaction[] {
  if (typeof body !== "object" || body === null || !("transactions" in body)) {
    throw new Error("The crawlers API returned an invalid PASELI transaction list.");
  }
  if (!Array.isArray(body.transactions)) {
    throw new Error("The crawlers API returned an invalid PASELI transaction list.");
  }

  const ids = new Set<number>();
  const transactions: PaseliTransaction[] = [];
  for (const value of body.transactions) {
    if (typeof value !== "object" || value === null) {
      throw new Error("The crawlers API returned an invalid PASELI transaction.");
    }
    if (
      !("id" in value) ||
      !Number.isSafeInteger(value.id) ||
      value.id <= 0 ||
      !("date" in value) ||
      typeof value.date !== "string" ||
      !isIsoDate(value.date) ||
      !("kind" in value) ||
      (value.kind !== "charge" && value.kind !== "payment") ||
      !("description" in value) ||
      typeof value.description !== "string" ||
      !("amount" in value) ||
      !Number.isSafeInteger(value.amount) ||
      value.amount <= 0
    ) {
      throw new Error("The crawlers API returned an invalid PASELI transaction.");
    }
    if (ids.has(value.id)) {
      throw new Error("The crawlers API returned duplicate PASELI transaction IDs.");
    }
    ids.add(value.id);
    transactions.push({
      id: value.id,
      date: value.date,
      kind: value.kind,
      description: value.description,
      amount: value.amount,
    });
  }
  return transactions;
}

async function waitForPaseliCrawl(
  baseUrl: string,
  fetcher: typeof fetch,
  options: Required<Pick<PaseliApiOptions, "now" | "sleep" | "timeoutMs" | "pollIntervalMs">>,
): Promise<{ status: "success" | "disabled" } | { status: "failure"; errorMessage: string }> {
  const deadline = options.now() + options.timeoutMs;
  const startUrl = makeUrl(baseUrl, "api/crawl/paseli");
  const startResponse = await request(fetcher, startUrl, { method: "POST" }, options.timeoutMs);
  if (options.now() >= deadline) {
    throw new Error("The PASELI crawl did not finish within 5 minutes.");
  }

  if (startResponse.status === 422) {
    const body = await readJson(startResponse);
    if (getErrorCode(body) === "crawler_disabled") return { status: "disabled" };
    throw new Error("The crawlers API rejected the PASELI crawl request.");
  }
  if (startResponse.status !== 202 && startResponse.status !== 409) {
    throw new Error(
      `The crawlers API could not start the PASELI crawl (HTTP ${startResponse.status}).`,
    );
  }
  const startBody = await readJson(startResponse);
  const expectedRunId = getRunId(startBody, startResponse.status === 409);
  if (!expectedRunId) {
    throw new Error("The crawlers API returned an invalid PASELI crawl ID.");
  }

  const statusUrl = makeUrl(baseUrl, "api/crawl/paseli/status");
  while (options.now() < deadline) {
    let response: Response;
    try {
      response = await request(fetcher, statusUrl, undefined, deadline - options.now());
    } catch {
      if (options.now() >= deadline) {
        throw new Error("The PASELI crawl did not finish within 5 minutes.");
      }
      throw new Error("Could not reach the crawlers API.");
    }
    if (options.now() >= deadline) {
      throw new Error("The PASELI crawl did not finish within 5 minutes.");
    }
    if (response.status === 404) {
      throw new Error("The crawlers API has no PASELI crawl to wait for.");
    }
    if (!response.ok) {
      throw new Error(
        `The crawlers API could not read PASELI crawl status (HTTP ${response.status}).`,
      );
    }

    const body = await readJson(response);
    if (
      typeof body !== "object" ||
      body === null ||
      !("status" in body) ||
      !("runId" in body) ||
      body.runId !== expectedRunId
    ) {
      throw new Error("The crawlers API returned an invalid PASELI crawl status.");
    }
    if (body.status === "success") return { status: "success" };
    if (body.status === "failure") {
      const failureMessage = getCrawlFailureMessage(body);
      if (failureMessage?.startsWith("auth_failed: ")) {
        return {
          status: "failure",
          errorMessage: "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
        };
      }
      if (failureMessage?.startsWith("secret_missing: ")) {
        return {
          status: "failure",
          errorMessage:
            "The PASELI crawl failed because its cookie is not registered. Register the PASELI cookie, then retry.",
        };
      }
      if (failureMessage?.startsWith("secret_corrupted: ")) {
        return {
          status: "failure",
          errorMessage:
            "The PASELI crawl failed because its cookie could not be read. Re-register the PASELI cookie, then retry.",
        };
      }
      return {
        status: "failure",
        errorMessage: "The PASELI crawl failed. Check the crawler configuration, then retry.",
      };
    }
    if (body.status !== "queued" && body.status !== "running") {
      throw new Error("The crawlers API returned an unknown PASELI crawl status.");
    }

    await options.sleep(Math.min(options.pollIntervalMs, deadline - options.now()));
  }
  throw new Error("The PASELI crawl did not finish within 5 minutes.");
}

export async function crawlAndReadPaseliTransactions(
  baseUrl: string,
  from: string,
  options: PaseliApiOptions = {},
): Promise<PaseliCrawlResult> {
  let normalizedBaseUrl: string;
  try {
    normalizedBaseUrl = new URL(baseUrl).toString();
  } catch {
    throw new Error("CRAWLERS_API_URL is not a valid URL.");
  }

  const fetcher = options.fetcher ?? globalThis.fetch;
  const status = await waitForPaseliCrawl(normalizedBaseUrl, fetcher, {
    now: options.now ?? Date.now,
    sleep:
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
    timeoutMs: options.timeoutMs ?? CRAWL_TIMEOUT_MS,
    pollIntervalMs: options.pollIntervalMs ?? POLL_INTERVAL_MS,
  });
  if (status.status === "disabled") return { status: "disabled" };

  const transactionsUrl = makeUrl(normalizedBaseUrl, "api/paseli/transactions");
  transactionsUrl.searchParams.set("from", from);
  const response = await request(fetcher, transactionsUrl);
  if (!response.ok) {
    throw new Error(
      `The crawlers API could not read PASELI transactions (HTTP ${response.status}).`,
    );
  }

  const transactions = parseTransactions(await readJson(response));
  return status.status === "failure"
    ? { status: "failed", transactions, errorMessage: status.errorMessage }
    : { status: "ready", transactions };
}
