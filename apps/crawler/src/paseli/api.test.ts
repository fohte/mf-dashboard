import { afterEach, describe, expect, test, vi } from "vitest";
import { crawlAndReadPaseliTransactions } from "./api.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("crawlAndReadPaseliTransactions", () => {
  test("does not read payments when crawlers reports that PASELI is disabled", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "crawler_disabled" } }), { status: 422 }),
      );

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).resolves.toEqual({ status: "disabled" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("waits for an already running crawl before reading payment history", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { activeRunId: 11 } }), { status: 409 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "running" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "success" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            transactions: [
              {
                id: 11,
                date: "2025-01-12",
                kind: "payment",
                description: "Service A",
                amount: 120,
              },
              { id: 12, date: "2025-01-13", kind: "charge", description: "Charge A", amount: 500 },
            ],
          }),
          { status: 200 },
        ),
      );
    const sleep = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher, sleep }),
    ).resolves.toMatchObject({ status: "ready", transactions: [{ id: 11 }, { id: 12 }] });
    expect(sleep).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(4);
    const transactionsUrl = fetcher.mock.calls[3]?.[0];
    expect(transactionsUrl).toBeInstanceOf(URL);
    expect((transactionsUrl as URL).searchParams.get("from")).toBe("2025-01-01");
  });

  test("waits through queued and running status responses before reading history", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 21, status: "queued" }), { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 21, status: "queued" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 21, status: "running" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 21, status: "success" }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ transactions: [] }), { status: 200 }));
    const sleep = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher, sleep }),
    ).resolves.toEqual({ status: "ready", transactions: [] });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  test.each([
    {
      sourceMessage: "auth_failed: private auth detail",
      expectedMessage: "The PASELI crawl failed. Re-register the PASELI cookie, then retry.",
    },
    {
      sourceMessage: "secret_missing: private secret detail",
      expectedMessage:
        "The PASELI crawl failed because its cookie is not registered. Register the PASELI cookie, then retry.",
    },
    {
      sourceMessage: "secret_corrupted: private secret detail",
      expectedMessage:
        "The PASELI crawl failed because its cookie could not be read. Re-register the PASELI cookie, then retry.",
    },
    {
      sourceMessage: "crawler_error: private service detail",
      expectedMessage: "The PASELI crawl failed. Check the crawler configuration, then retry.",
    },
  ])(
    "reads saved history after crawl failure with message prefix $sourceMessage",
    async ({ sourceMessage, expectedMessage }) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              runId: 11,
              status: "failure",
              error: { message: sourceMessage },
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              transactions: [
                {
                  id: 21,
                  date: "2025-01-12",
                  kind: "payment",
                  description: "Service A",
                  amount: 120,
                },
              ],
            }),
            { status: 200 },
          ),
        );

      await expect(
        crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
      ).resolves.toEqual({
        status: "failed",
        transactions: [
          {
            id: 21,
            date: "2025-01-12",
            kind: "payment",
            description: "Service A",
            amount: 120,
          },
        ],
        errorMessage: expectedMessage,
      });
      expect(fetcher).toHaveBeenCalledTimes(3);
      const transactionsUrl = fetcher.mock.calls[2]?.[0];
      expect(transactionsUrl).toBeInstanceOf(URL);
      expect((transactionsUrl as URL).pathname).toBe("/api/paseli/transactions");
      expect(expectedMessage).not.toContain("private");
    },
  );

  test("rejects an invalid CRAWLERS_API_URL without requesting the API", async () => {
    const fetcher = vi.fn<typeof fetch>();

    await expect(
      crawlAndReadPaseliTransactions("invalid-url", "2025-01-01", { fetcher }),
    ).rejects.toThrow(/^CRAWLERS_API_URL is not a valid URL\.$/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("fails when the crawlers API cannot start a crawl", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 500 }));

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).rejects.toThrow("The crawlers API could not start the PASELI crawl (HTTP 500).");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  test("fails when the crawlers API returns an HTTP error while checking status", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).rejects.toThrow("The crawlers API could not read PASELI crawl status (HTTP 503).");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test("fails when the crawlers API has no run to wait for", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "no_run" } }), { status: 404 }),
      );

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).rejects.toThrow("The crawlers API has no PASELI crawl to wait for.");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test("fails when the crawlers API returns an HTTP error while reading transactions", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "success" }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 502 }));

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).rejects.toThrow("The crawlers API could not read PASELI transactions (HTTP 502).");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  test("keeps the saved-history read error when a failed crawl has no readable history", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            runId: 11,
            status: "failure",
            error: { message: "auth_failed: private auth detail" },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 502 }));

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).rejects.toThrow("The crawlers API could not read PASELI transactions (HTTP 502).");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  test("fails when the crawl stays active for the full timeout", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
      )
      .mockImplementation(
        async () => new Response(JSON.stringify({ runId: 11, status: "running" }), { status: 200 }),
      );
    let currentTime = 0;
    const sleep = async (milliseconds: number) => {
      currentTime += milliseconds;
    };

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", {
        fetcher,
        now: () => currentTime,
        sleep,
        timeoutMs: 2_000,
        pollIntervalMs: 1_000,
      }),
    ).rejects.toThrow("The PASELI crawl did not finish within 5 minutes.");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  test("rejects transaction dates that are not valid ISO dates", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "success" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            transactions: [
              {
                id: 11,
                date: "2025-02-30",
                kind: "payment",
                description: "Service A",
                amount: 120,
              },
            ],
          }),
          { status: 200 },
        ),
      );

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).rejects.toThrow("The crawlers API returned an invalid PASELI transaction.");
  });

  test("rejects duplicate transaction IDs", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "queued" }), { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ runId: 11, status: "success" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            transactions: [
              {
                id: 11,
                date: "2025-02-12",
                kind: "payment",
                description: "Service A",
                amount: 120,
              },
              {
                id: 11,
                date: "2025-02-13",
                kind: "payment",
                description: "Service B",
                amount: 140,
              },
            ],
          }),
          { status: 200 },
        ),
      );

    await expect(
      crawlAndReadPaseliTransactions("http://crawlers.example", "2025-01-01", { fetcher }),
    ).rejects.toThrow("The crawlers API returned duplicate PASELI transaction IDs.");
  });
});
