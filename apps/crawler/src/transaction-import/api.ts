export interface ImportedTransaction {
  id: number;
  date: string;
  kind: "charge" | "payment";
  description: string;
  amount: number;
}

export interface TransactionImportResult {
  account: string;
  transactions: ImportedTransaction[];
  refreshError: string | null;
}

interface TransactionImportOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseResponse(value: unknown): TransactionImportResult {
  if (
    !isRecord(value) ||
    typeof value.account !== "string" ||
    value.account.trim().length === 0 ||
    !Array.isArray(value.transactions) ||
    !(value.refreshError === null || typeof value.refreshError === "string")
  ) {
    throw new Error("The transaction import endpoint returned an invalid response.");
  }

  const refreshError =
    typeof value.refreshError === "string"
      ? (value.refreshError.split(/\r\n|\n|\r/u, 1)[0] ?? "")
      : null;
  if (refreshError !== null && refreshError.trim().length === 0) {
    throw new Error("The transaction import endpoint returned an invalid response.");
  }

  const ids = new Set<number>();
  const transactions: ImportedTransaction[] = [];
  for (const transaction of value.transactions) {
    if (
      !isRecord(transaction) ||
      !Number.isSafeInteger(transaction.id) ||
      (transaction.id as number) <= 0 ||
      typeof transaction.date !== "string" ||
      !isIsoDate(transaction.date) ||
      (transaction.kind !== "charge" && transaction.kind !== "payment") ||
      typeof transaction.description !== "string" ||
      !Number.isSafeInteger(transaction.amount) ||
      (transaction.amount as number) <= 0 ||
      ids.has(transaction.id as number)
    ) {
      throw new Error("The transaction import endpoint returned an invalid transaction.");
    }
    ids.add(transaction.id as number);
    transactions.push({
      id: transaction.id as number,
      date: transaction.date,
      kind: transaction.kind,
      description: transaction.description,
      amount: transaction.amount as number,
    });
  }

  return {
    account: value.account,
    transactions,
    refreshError,
  };
}

export async function fetchImportedTransactions(
  endpointUrl: string,
  from: string,
  options: TransactionImportOptions = {},
): Promise<TransactionImportResult> {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    throw new Error("TRANSACTION_IMPORT_URL is not a valid URL.");
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await (options.fetcher ?? globalThis.fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from }),
      signal: controller.signal,
    });
    if (response.status !== 200) {
      throw new Error(`The transaction import endpoint returned HTTP ${response.status}.`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error("The transaction import endpoint returned an invalid response.");
    }
    return parseResponse(body);
  } catch (error) {
    if (timedOut)
      throw new Error("The transaction import endpoint did not respond within 5 minutes.");
    if (error instanceof Error && error.message.startsWith("The transaction import endpoint")) {
      throw error;
    }
    throw new Error("Could not reach the transaction import endpoint.");
  } finally {
    clearTimeout(timeout);
  }
}
