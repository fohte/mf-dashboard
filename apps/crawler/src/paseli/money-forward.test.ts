import type { Page } from "playwright";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  selectPaseliAccountHash,
  selectPaseliTransferAccountHash,
  submitPaseliTransferTarget,
  submitPaseliPayment,
} from "./money-forward.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("selectPaseliAccountHash", () => {
  test("returns the only PASELI account option", () => {
    expect(
      selectPaseliAccountHash([
        { value: "0", label: "なし" },
        { value: "account-a", label: "PASELI   (1,200円)" },
      ]),
    ).toBe("account-a");
  });

  test("matches fullwidth labels and ignores letter case", () => {
    expect(
      selectPaseliAccountHash([{ value: "account-a", label: "ｐａｓｅｌｉ　（1，200円）" }]),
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

describe("selectPaseliTransferAccountHash", () => {
  test("returns the only normalized PASELI transfer destination", () => {
    expect(
      selectPaseliTransferAccountHash([
        { value: "0", label: "None" },
        { value: "account-a", label: "ｐａｓｅｌｉ Wallet" },
      ]),
    ).toBe("account-a");
  });

  test("fails when the destination is missing, ambiguous, or has no usable value", () => {
    const expected = "Exactly one PASELI transfer destination must be available.";
    expect(() => selectPaseliTransferAccountHash([{ value: "0", label: "None" }])).toThrow(
      expected,
    );
    expect(() =>
      selectPaseliTransferAccountHash([
        { value: "account-a", label: "PASELI Wallet A" },
        { value: "account-b", label: "PASELI Wallet B" },
      ]),
    ).toThrow(expected);
    expect(() => selectPaseliTransferAccountHash([{ value: "", label: "PASELI Wallet" }])).toThrow(
      expected,
    );
    expect(() => selectPaseliTransferAccountHash([{ value: "0", label: "PASELI Wallet" }])).toThrow(
      expected,
    );
  });
});

describe("submitPaseliTransferTarget", () => {
  test("waits for transfer options and destination save responses", async () => {
    const events: string[] = [];
    const waitForResponse = vi
      .fn<(...args: unknown[]) => Promise<{ ok: () => boolean }>>()
      .mockResolvedValue({ ok: () => true });
    const locator = vi
      .fn<
        (selector: string) => {
          selectOption: () => Promise<void>;
          click: () => Promise<void>;
          first: () => { waitFor: () => Promise<void> };
        }
      >()
      .mockImplementation((selector) => ({
        selectOption: async () => {
          events.push(`select:${selector}`);
        },
        click: async () => {
          events.push(`click:${selector}`);
        },
        first: () => ({
          waitFor: async () => {
            events.push(`wait:${selector}`);
          },
        }),
      }));
    const page = {
      waitForResponse,
      locator,
    } as unknown as Page;

    await submitPaseliTransferTarget(page, "account-a");

    expect(waitForResponse).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      "select:#user_asset_act_partner_account_id_hash",
      "wait:#select-sub-account select option",
      "click:#submit-button_type",
    ]);
  });
});

describe("submitPaseliPayment", () => {
  test("uses the URL-encoded XMLHttpRequest form contract", async () => {
    class TestFormData {
      private readonly values = new Map<string, string>([["form_token", "fake-token"]]);

      constructor(_form: unknown) {}

      set(name: string, value: string) {
        this.values.set(name, value);
      }

      entries() {
        return this.values.entries();
      }
    }
    const form = { getAttribute: vi.fn<() => string | null>(() => "/cf/create") };
    const document = {
      querySelector: (selector: string) => {
        if (selector === "form#form-user-asset-act[action='/cf/create']") return form;
        if (selector === "meta[name='csrf-token']") return { content: "fake-csrf-token" };
        return null;
      },
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("document", document);
    vi.stubGlobal("FormData", TestFormData);
    vi.stubGlobal("fetch", fetchMock);

    const evaluate = vi.fn<
      (fn: (value: unknown) => Promise<unknown>, value: unknown) => Promise<unknown>
    >(async (fn, value) => fn(value));
    const page = { evaluate } as unknown as Page;
    await submitPaseliPayment(
      page,
      { date: "2025-02-12", description: "Service A", amount: 120 },
      "account-a",
    );

    const fetchCall = fetchMock.mock.calls[0];
    if (!fetchCall) throw new Error("Money Forward fetch was not called.");
    const [url, init] = fetchCall;
    if (!init) throw new Error("Money Forward fetch options were not provided.");
    const body = init.body as URLSearchParams;
    expect(url).toBe("/cf/create");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toMatchObject({
      Accept: "*/*;q=0.5, text/javascript, application/javascript",
      "X-CSRF-Token": "fake-csrf-token",
      "X-Requested-With": "XMLHttpRequest",
    });
    expect(body).toBeInstanceOf(URLSearchParams);
    expect(body.get("form_token")).toBe("fake-token");
    expect(body.get("user_asset_act[updated_at]")).toBe("2025/02/12");
    expect(body.get("user_asset_act[amount]")).toBe("120");
    expect(body.get("user_asset_act[sub_account_id_hash]")).toBe("account-a");
    expect(body.get("user_asset_act[content]")).toBe("Service A");
    expect(body.get("commit")).toBe("保存する");
  });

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
