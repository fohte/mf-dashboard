import type { Page } from "playwright";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  assertPaseliAccountOptionsAvailable,
  selectPaseliAccountHash,
  selectPaseliTransferAccountHash,
  switchPaseliChargeToTransfer,
  submitPaseliTransferTarget,
  submitPaseliPayment,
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

  test("also requires a unique transfer destination before a charge can be changed", () => {
    expect(() =>
      assertPaseliAccountOptionsAvailable([
        { value: "account-a", label: "PASELI (1,200円)" },
        { value: "account-b", label: "PASELI Wallet" },
      ]),
    ).toThrow("Exactly one PASELI transfer destination must be available.");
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
          events.push(`wait:${selector}`);
        },
      }),
      locator: (child) => ({
        click: async () => {
          events.push(`click:${child}`);
        },
      }),
      waitFor: async () => {
        events.push(`wait:${selector}`);
      },
    }));
    const page = {
      waitForResponse,
      locator,
      waitForTimeout: async (milliseconds: number) => {
        events.push(`delay:${milliseconds}`);
      },
    } as unknown as Page;

    await submitPaseliTransferTarget(page, "account-a");

    expect(waitForResponse).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      "select:#user_asset_act_partner_account_id_hash",
      "finished:fetch_transfer",
      "wait:[name='user_asset_act[partner_sub_account_id_hash]']",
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
    const locator = vi.fn<(selector: string) => MockLocator>((selector) => ({
      selectOption: async () => undefined,
      click: selector === "#submit-button_type" ? save : async () => undefined,
      first: () => ({ waitFor: async () => undefined }),
      locator: () => {
        throw new Error("Unexpected nested locator.");
      },
      waitFor: async () => undefined,
    }));
    const waitForTimeout = vi.fn<(milliseconds: number) => Promise<void>>(async () => undefined);
    const page = { waitForResponse, locator, waitForTimeout } as unknown as Page;

    await expect(submitPaseliTransferTarget(page, "account-a")).rejects.toThrow(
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
    const locator = vi.fn<(selector: string) => MockLocator>((_selector) => ({
      selectOption: async () => undefined,
      click,
      first: () => ({ waitFor: async () => undefined }),
      locator: () => {
        throw new Error("Unexpected nested locator.");
      },
      waitFor: async () => undefined,
    }));
    const page = {
      waitForResponse,
      locator,
      waitForTimeout: async () => undefined,
    } as unknown as Page;

    await expect(submitPaseliTransferTarget(page, "account-a")).rejects.toThrow(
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
    const locator = vi.fn<(selector: string) => MockLocator>(() => ({
      selectOption: async () => undefined,
      click: async () => undefined,
      first: () => ({ waitFor: async () => undefined }),
      locator: () => {
        throw new Error("Unexpected nested locator.");
      },
      waitFor: async () => undefined,
    }));
    const page = {
      waitForResponse,
      locator,
      waitForTimeout: async () => undefined,
    } as unknown as Page;

    await expect(submitPaseliTransferTarget(page, "account-a")).rejects.toThrow(
      "Money Forward rejected the transfer destination (HTTP 422).",
    );
    expect(waitForResponse).toHaveBeenCalledTimes(2);
  });
});

describe("switchPaseliChargeToTransfer", () => {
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
      return {
        locator: (child: string) => {
          selectors.push(child);
          return { click: async () => undefined };
        },
        selectOption: async () => undefined,
        first: () => ({ waitFor: async () => undefined }),
        click: async () => undefined,
        waitFor: async () => undefined,
      };
    });
    const page = { waitForResponse, locator } as unknown as Page;

    await expect(switchPaseliChargeToTransfer(page, "mf-a")).rejects.toThrow(
      "Money Forward rejected the transfer type change (HTTP 409).",
    );

    expect(selectors).toContain(".js-switch-transfer[data-link*='change_type=enable_transfer']");
    expect(waitForResponse).toHaveBeenCalledOnce();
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
