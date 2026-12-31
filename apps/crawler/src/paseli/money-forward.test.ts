import type { Page } from "playwright";
import { describe, expect, test, vi } from "vitest";
import { selectPaseliAccountHash, submitPaseliPayment } from "./money-forward.js";

describe("selectPaseliAccountHash", () => {
  test("returns the only PASELI account option", () => {
    expect(
      selectPaseliAccountHash([
        { value: "0", label: "なし" },
        { value: "account-a", label: "PASELI   (1,200円)" },
      ]),
    ).toBe("account-a");
  });

  test("fails when the PASELI account is missing or ambiguous", () => {
    expect(() => selectPaseliAccountHash([{ value: "0", label: "なし" }])).toThrow(
      "Exactly one PASELI account must be available as a spending source.",
    );
    expect(() =>
      selectPaseliAccountHash([
        { value: "account-a", label: "PASELI (1,200円)" },
        { value: "account-b", label: "PASELI (2,400円)" },
      ]),
    ).toThrow("Exactly one PASELI account must be available as a spending source.");
  });
});

describe("submitPaseliPayment", () => {
  test("throws a safe error when Money Forward rejects a registration", async () => {
    const page = {
      evaluate: vi
        .fn<(...args: unknown[]) => Promise<{ kind: "response"; status: number; ok: boolean }>>()
        .mockResolvedValue({ kind: "response", status: 500, ok: false }),
    } as unknown as Page;

    await expect(
      submitPaseliPayment(
        page,
        { date: "2025-02-12", description: "Service A", amount: 120 },
        "account-a",
      ),
    ).rejects.toThrow("Money Forward rejected a PASELI payment (HTTP 500).");
  });

  test("does not treat an error response as a saved transaction", async () => {
    const page = {
      evaluate: vi
        .fn<(...args: unknown[]) => Promise<{ kind: "invalid_form" }>>()
        .mockResolvedValue({ kind: "invalid_form" }),
    } as unknown as Page;

    await expect(
      submitPaseliPayment(
        page,
        { date: "2025-02-12", description: "Service A", amount: 120 },
        "account-a",
      ),
    ).rejects.toThrow("Money Forward payment form is unavailable.");
  });
});
