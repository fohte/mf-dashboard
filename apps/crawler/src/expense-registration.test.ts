import type { Page } from "playwright";
import { describe, expect, test, vi } from "vitest";
import { submitExpense } from "./expense-registration.js";

const expense = { date: "2025-02-12", description: "Service A", amount: 120 };

function pageWith(evaluate: () => Promise<unknown>): Page {
  return { evaluate: vi.fn<() => Promise<unknown>>(evaluate) } as unknown as Page;
}

describe("submitExpense", () => {
  test.each([
    {
      name: "a successful response",
      evaluated: { kind: "response", status: 200, ok: true },
      expected: { kind: "accepted" },
    },
    {
      name: "a non-2xx response",
      evaluated: { kind: "response", status: 422, ok: false },
      expected: { kind: "unconfirmed", status: 422 },
    },
    {
      name: "a missing form",
      evaluated: { kind: "invalid_form" },
      expected: { kind: "not_sent", reason: "invalid_form" },
    },
    {
      name: "a missing CSRF token",
      evaluated: { kind: "missing_csrf" },
      expected: { kind: "not_sent", reason: "missing_csrf" },
    },
  ])("reports $name", async ({ evaluated, expected }) => {
    const page = pageWith(async () => evaluated);

    await expect(submitExpense(page, expense, "account-a")).resolves.toEqual(expected);
  });

  test("does not claim that nothing was sent after a communication error", async () => {
    const page = pageWith(async () => {
      throw new Error("network error");
    });

    await expect(submitExpense(page, expense, "account-a")).resolves.toEqual({
      kind: "unconfirmed",
      status: null,
    });
  });
});
