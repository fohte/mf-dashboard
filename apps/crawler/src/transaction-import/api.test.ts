import { describe, expect, test, vi } from "vitest";
import { fetchImportedTransactions } from "./api.js";

const validResponse = {
  account: "Example Pay",
  transactions: [
    { id: 1, date: "2026-01-10", kind: "payment", description: "Example Shop", amount: 500 },
    { id: 2, date: "2026-01-09", kind: "charge", description: "Example charge", amount: 1000 },
  ],
  refreshError: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("fetchImportedTransactions", () => {
  test("sends one POST with the from date and parses the response", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(validResponse));

    await expect(
      fetchImportedTransactions("https://example.test/import", "2026-01-01", { fetcher }),
    ).resolves.toEqual(validResponse);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      new URL("https://example.test/import"),
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: "2026-01-01" }),
      }),
    );
  });

  test("uses only the first line of refreshError", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse({ ...validResponse, refreshError: "Refresh failed\nprivate detail" }),
      );

    await expect(
      fetchImportedTransactions("https://example.test/import", "2026-01-01", { fetcher }),
    ).resolves.toMatchObject({ refreshError: "Refresh failed" });
  });

  test("rejects non-200 responses", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(validResponse, 201));

    await expect(
      fetchImportedTransactions("https://example.test/import", "2026-01-01", { fetcher }),
    ).rejects.toThrow("HTTP 201");
  });

  test("rejects an invalid endpoint URL without making a request", async () => {
    const fetcher = vi.fn<typeof fetch>();

    await expect(fetchImportedTransactions("not a URL", "2026-01-01", { fetcher })).rejects.toThrow(
      "TRANSACTION_IMPORT_URL is not a valid URL.",
    );

    expect(fetcher).not.toHaveBeenCalled();
  });

  test("hides request errors from the configured endpoint", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("https://example.test/private?token=secret"));

    await expect(
      fetchImportedTransactions("https://example.test/import", "2026-01-01", { fetcher }),
    ).rejects.toThrow("Could not reach the transaction import endpoint.");
  });

  test.each([
    { ...validResponse, account: "" },
    { ...validResponse, refreshError: 1 },
    { ...validResponse, refreshError: "\nsecond line" },
    { ...validResponse, transactions: [{ ...validResponse.transactions[0], id: 0 }] },
    { ...validResponse, transactions: [{ ...validResponse.transactions[0], date: "2026-02-30" }] },
    { ...validResponse, transactions: [{ ...validResponse.transactions[0], kind: "refund" }] },
    { ...validResponse, transactions: [{ ...validResponse.transactions[0], amount: 0 }] },
    {
      ...validResponse,
      transactions: [validResponse.transactions[0], validResponse.transactions[0]],
    },
  ])("rejects a response with the wrong shape", async (body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(body));

    await expect(
      fetchImportedTransactions("https://example.test/import", "2026-01-01", { fetcher }),
    ).rejects.toThrow("invalid");
  });

  test("fails when the request times out", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );

    await expect(
      fetchImportedTransactions("https://example.test/import", "2026-01-01", {
        fetcher,
        timeoutMs: 1,
      }),
    ).rejects.toThrow("within 5 minutes");
  });
});
