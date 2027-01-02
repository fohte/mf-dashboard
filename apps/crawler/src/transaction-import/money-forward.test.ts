import { runInNewContext } from "node:vm";
import type { Page } from "playwright";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  assertImportedAccountOptionsAvailable,
  isImportedTransferTarget,
  selectImportedAccountHash,
  selectImportedTransferAccountHash,
  switchImportedChargeToTransfer,
  submitImportedTransferTarget,
  submitImportedPayment,
} from "./money-forward.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

type MoneyForwardResponse = Awaited<ReturnType<Page["waitForResponse"]>>;
type WaitForResponseMock = (
  predicate: (candidate: MoneyForwardResponse) => boolean,
) => Promise<MoneyForwardResponse>;

interface MockLocator {
  click: () => Promise<void>;
  first: () => { waitFor: () => Promise<void> };
  locator: (selector: string) => { click: () => Promise<void> };
  selectOption: () => Promise<void>;
  waitFor: () => Promise<void>;
}

function response(
  url: string,
  method: string,
  status = 200,
  finished: () => Promise<Error | null> = async () => null,
): MoneyForwardResponse {
  return {
    url: () => url,
    request: () => ({ method: () => method }),
    ok: () => status >= 200 && status < 300,
    status: () => status,
    finished,
  } as MoneyForwardResponse;
}

function mockLocator(overrides: Partial<MockLocator> = {}): MockLocator {
  return {
    click: async () => undefined,
    first: () => ({ waitFor: async () => undefined }),
    locator: () => {
      throw new Error("Unexpected nested locator.");
    },
    selectOption: async () => undefined,
    waitFor: async () => undefined,
    ...overrides,
  };
}

describe("selectImportedAccountHash", () => {
  test("matches the configured account name literally", () => {
    expect(
      selectImportedAccountHash(
        [
          { value: "0", label: "なし" },
          { value: "account-a", label: "Example.* Pay   (1,200円)" },
        ],
        "Example.* Pay",
      ),
    ).toBe("account-a");
  });

  test("matches fullwidth labels and ignores letter case", () => {
    expect(
      selectImportedAccountHash(
        [{ value: "account-a", label: "ｅｘａｍｐｌｅ　ｐａｙ　（1，200円）" }],
        "EXAMPLE PAY",
      ),
    ).toBe("account-a");
  });

  test("fails when the source account is missing or ambiguous", () => {
    expect(() => selectImportedAccountHash([{ value: "0", label: "なし" }], "Example Pay")).toThrow(
      "Exactly one source account must be available as a spending source.",
    );
    expect(() =>
      selectImportedAccountHash(
        [
          { value: "account-a", label: "Example Pay (1,200円)" },
          { value: "account-b", label: "Example Pay (2,400円)" },
        ],
        "Example Pay",
      ),
    ).toThrow("Exactly one source account must be available as a spending source.");
  });

  test("also requires a unique transfer destination before a charge can be changed", () => {
    expect(() =>
      assertImportedAccountOptionsAvailable(
        [
          { value: "account-a", label: "Example Pay (1,200円)" },
          { value: "account-b", label: "Example Pay Wallet" },
        ],
        "Example Pay",
      ),
    ).toThrow("Exactly one source transfer destination must be available.");
  });
});

describe("selectImportedTransferAccountHash", () => {
  test("returns the only normalized source transfer destination", () => {
    expect(
      selectImportedTransferAccountHash(
        [
          { value: "0", label: "None" },
          { value: "account-a", label: "Ｅｘａｍｐｌｅ　Ｐａｙ Wallet" },
        ],
        "Example Pay",
      ),
    ).toBe("account-a");
  });

  test("fails when the destination is missing, ambiguous, or has no usable value", () => {
    const expected = "Exactly one source transfer destination must be available.";
    expect(() =>
      selectImportedTransferAccountHash([{ value: "0", label: "None" }], "Example Pay"),
    ).toThrow(expected);
    expect(() =>
      selectImportedTransferAccountHash(
        [
          { value: "account-a", label: "Example Pay Wallet A" },
          { value: "account-b", label: "Example Pay Wallet B" },
        ],
        "Example Pay",
      ),
    ).toThrow(expected);
    expect(() =>
      selectImportedTransferAccountHash(
        [{ value: "", label: "Example Pay Wallet" }],
        "Example Pay",
      ),
    ).toThrow(expected);
    expect(() =>
      selectImportedTransferAccountHash(
        [{ value: "0", label: "Example Pay Wallet" }],
        "Example Pay",
      ),
    ).toThrow(expected);
  });
});

describe("isImportedTransferTarget", () => {
  test("checks the target text outside the serialized browser callback", async () => {
    const target = { textContent: "Ｅｘａｍｐｌｅ　Ｐａｙ Wallet" };
    const row = { querySelector: (_selector: string) => target };
    const browserCSS = { escape: (value: string) => value };
    const browserDocument = {
      querySelector: (selector: string) => (selector === "#change_act_type_mf-a" ? null : row),
    };
    const page = {
      evaluate: async (callback: (id: string) => string | null, id: string) => {
        return runInNewContext(`(${callback.toString()})(id)`, {
          id,
          CSS: browserCSS,
          document: browserDocument,
        }) as string | null;
      },
    } as unknown as Page;

    await expect(isImportedTransferTarget(page, "mf-a", "Example Pay")).resolves.toBe(true);
    await expect(isImportedTransferTarget(page, "mf-a", "Different Pay")).resolves.toBe(false);
  });
});

describe("submitImportedTransferTarget", () => {
  test("waits for transfer options and destination save responses", async () => {
    const events: string[] = [];
    const responses = [
      response("/cf/fetch_transfer", "GET"),
      response("/cf/fetch_transfer", "POST", 200, async () => {
        events.push("finished:fetch_transfer");
        return null;
      }),
      response("/cf/update", "POST"),
    ];
    const waitForResponse = vi.fn<WaitForResponseMock>(
      async (predicate: (candidate: MoneyForwardResponse) => boolean) => {
        const match = responses.find(predicate);
        if (!match) throw new Error("No matching response.");
        return match;
      },
    );
    const locator = vi.fn<(selector: string) => MockLocator>().mockImplementation((selector) => ({
      selectOption: async () => {
        events.push(`select:${selector}`);
      },
      click: async () => {
        events.push(`click:${selector}`);
      },
      first: () => ({
        waitFor: async () => {
          events.push(`wait:first:${selector}`);
        },
      }),
      locator: (child) => ({
        click: async () => {
          events.push(`click:${child}`);
        },
      }),
      waitFor: async () => {
        events.push(`wait:${selector}`);
        if (selector === "[name='user_asset_act[partner_sub_account_id_hash]']") {
          throw new Error("Strict mode: multiple matching form fields.");
        }
      },
    }));
    const page = {
      waitForResponse,
      locator,
      waitForTimeout: async (milliseconds: number) => {
        events.push(`delay:${milliseconds}`);
      },
    } as unknown as Page;

    await submitImportedTransferTarget(page, "account-a");

    expect(waitForResponse).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      "select:#user_asset_act_partner_account_id_hash",
      "finished:fetch_transfer",
      "wait:first:[name='user_asset_act[partner_sub_account_id_hash]']",
      "delay:2000",
      "click:#submit-button_type",
    ]);
  });

  test("does not save when the transfer options response fails to finish", async () => {
    const optionsResponse = response(
      "/cf/fetch_transfer",
      "POST",
      200,
      async () => new Error("fixture response failure"),
    );
    const waitForResponse = vi.fn<WaitForResponseMock>(async (predicate) => {
      if (!predicate(optionsResponse)) throw new Error("No matching response.");
      return optionsResponse;
    });
    const save = vi.fn<() => Promise<void>>(async () => undefined);
    const locator = vi.fn<(selector: string) => MockLocator>((selector) =>
      mockLocator({
        click: selector === "#submit-button_type" ? save : async () => undefined,
      }),
    );
    const waitForTimeout = vi.fn<(milliseconds: number) => Promise<void>>(async () => undefined);
    const page = { waitForResponse, locator, waitForTimeout } as unknown as Page;

    await expect(submitImportedTransferTarget(page, "account-a")).rejects.toThrow(
      "Money Forward transfer destination options response did not finish.",
    );

    expect(save).not.toHaveBeenCalled();
    expect(waitForTimeout).not.toHaveBeenCalled();
  });

  test("does not save when transfer options are rejected", async () => {
    const waitForResponse = vi.fn<WaitForResponseMock>(
      async (predicate: (candidate: MoneyForwardResponse) => boolean) => {
        const rejected = response("/cf/fetch_transfer", "POST", 503);
        if (!predicate(rejected)) throw new Error("No matching response.");
        return rejected;
      },
    );
    const click = vi.fn<() => Promise<void>>(async () => undefined);
    const locator = vi.fn<(selector: string) => MockLocator>(() => mockLocator({ click }));
    const page = {
      waitForResponse,
      locator,
      waitForTimeout: async () => undefined,
    } as unknown as Page;

    await expect(submitImportedTransferTarget(page, "account-a")).rejects.toThrow(
      "Money Forward rejected transfer destination options (HTTP 503).",
    );

    expect(click).not.toHaveBeenCalled();
    expect(waitForResponse).toHaveBeenCalledOnce();
  });

  test("reports a rejected destination save with its stage and status", async () => {
    const responses = [response("/cf/fetch_transfer", "POST"), response("/cf/update", "POST", 422)];
    const waitForResponse = vi.fn<WaitForResponseMock>(
      async (predicate: (candidate: MoneyForwardResponse) => boolean) => {
        const match = responses.find(predicate);
        if (!match) throw new Error("No matching response.");
        return match;
      },
    );
    const locator = vi.fn<(selector: string) => MockLocator>(() => mockLocator());
    const page = {
      waitForResponse,
      locator,
      waitForTimeout: async () => undefined,
    } as unknown as Page;

    await expect(submitImportedTransferTarget(page, "account-a")).rejects.toThrow(
      "Money Forward rejected the transfer destination (HTTP 422).",
    );
    expect(waitForResponse).toHaveBeenCalledTimes(2);
  });
});

describe("switchImportedChargeToTransfer", () => {
  test("uses the enable link and reports a rejected type change", async () => {
    const selectors: string[] = [];
    const waitForResponse = vi.fn<WaitForResponseMock>(
      async (predicate: (candidate: MoneyForwardResponse) => boolean) => {
        const rejected = response("/cf/change_type", "PUT", 409);
        if (!predicate(rejected)) throw new Error("No matching response.");
        return rejected;
      },
    );
    const locator = vi.fn<(selector: string) => MockLocator>((selector) => {
      selectors.push(selector);
      return mockLocator({
        locator: (child: string) => {
          selectors.push(child);
          return { click: async () => undefined };
        },
        click: async () => undefined,
      });
    });
    const page = { waitForResponse, locator } as unknown as Page;

    await expect(switchImportedChargeToTransfer(page, "mf-a")).rejects.toThrow(
      "Money Forward rejected the transfer type change (HTTP 409).",
    );

    expect(selectors).toContain(".js-switch-transfer[data-link*='change_type=enable_transfer']");
    expect(waitForResponse).toHaveBeenCalledOnce();
  });
});

describe("submitImportedPayment", () => {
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
    await submitImportedPayment(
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
      submitImportedPayment(
        page,
        { date: "2025-02-12", description: "Service A", amount: 120 },
        "account-a",
      ),
    ).rejects.toThrow("Money Forward rejected a source payment (HTTP 500).");
  });

  test("does not treat an error response as a saved transaction", async () => {
    const page = {
      evaluate: vi
        .fn<(...args: unknown[]) => Promise<{ kind: "invalid_form" }>>()
        .mockResolvedValue({ kind: "invalid_form" }),
    } as unknown as Page;

    await expect(
      submitImportedPayment(
        page,
        { date: "2025-02-12", description: "Service A", amount: 120 },
        "account-a",
      ),
    ).rejects.toThrow("Money Forward payment form is unavailable.");
  });

  test.each([
    {
      name: "a communication error",
      evaluate: async () => {
        throw new Error("network error");
      },
      message: "Could not submit a source payment to Money Forward.",
    },
    {
      name: "a missing CSRF token",
      evaluate: async () => ({ kind: "missing_csrf" }),
      message: "Money Forward CSRF token is unavailable.",
    },
  ])("reports $name with the import wording", async ({ evaluate, message }) => {
    const page = {
      evaluate: vi.fn<() => Promise<unknown>>(evaluate),
    } as unknown as Page;

    await expect(
      submitImportedPayment(
        page,
        { date: "2025-02-12", description: "Service A", amount: 120 },
        "account-a",
      ),
    ).rejects.toThrow(message);
  });
});
