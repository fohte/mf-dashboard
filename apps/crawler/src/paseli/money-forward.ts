import type { Page } from "playwright";
import type { PaseliTransaction } from "./api.js";

interface AccountOption {
  value: string;
  label: string;
}

export function selectPaseliAccountHash(options: readonly AccountOption[]): string {
  const paseliOptions = options.filter((option) =>
    /^PASELI\s*\(/iu.test(option.label.normalize("NFKC").trim()),
  );
  if (
    paseliOptions.length !== 1 ||
    !paseliOptions[0] ||
    !paseliOptions[0].value ||
    paseliOptions[0].value === "0"
  ) {
    throw new Error("Exactly one PASELI account must be available as a spending source.");
  }
  return paseliOptions[0].value;
}

export async function getPaseliAccountHash(page: Page): Promise<string> {
  let options: AccountOption[] | null;
  try {
    options = await page.evaluate(() => {
      const form = document.querySelector<HTMLFormElement>(
        "form#form-user-asset-act[action='/cf/create']",
      );
      const select = form?.querySelector<HTMLSelectElement>("#user_asset_act_sub_account_id_hash");
      if (!form || !select) return null;
      return Array.from(select.options).map((option) => ({
        value: option.value,
        label: option.textContent ?? "",
      }));
    });
  } catch {
    throw new Error("Could not read Money Forward spending source options.");
  }
  if (!options) throw new Error("Money Forward payment form is unavailable.");
  return selectPaseliAccountHash(options);
}

export async function submitPaseliPayment(
  page: Page,
  payment: Pick<PaseliTransaction, "date" | "description" | "amount">,
  subAccountIdHash: string,
): Promise<void> {
  let result:
    | { kind: "response"; status: number; ok: boolean }
    | { kind: "invalid_form" }
    | { kind: "missing_csrf" };
  try {
    result = await page.evaluate(
      async ({ date, description, amount, subAccountId }) => {
        const form = document.querySelector<HTMLFormElement>(
          "form#form-user-asset-act[action='/cf/create']",
        );
        if (!form) return { kind: "invalid_form" } as const;
        const csrfToken =
          document.querySelector<HTMLMetaElement>("meta[name='csrf-token']")?.content;
        if (!csrfToken) return { kind: "missing_csrf" } as const;

        const formData = new FormData(form);
        formData.set("user_asset_act[updated_at]", date.replaceAll("-", "/"));
        formData.set("user_asset_act[amount]", String(amount));
        formData.set("user_asset_act[sub_account_id_hash]", subAccountId);
        formData.set("user_asset_act[content]", description);
        formData.set("commit", "保存する");
        const body = new URLSearchParams();
        for (const [name, value] of formData.entries()) {
          if (typeof value === "string") body.append(name, value);
        }

        const response = await fetch(form.getAttribute("action") ?? "/cf/create", {
          method: "POST",
          headers: {
            Accept: "*/*;q=0.5, text/javascript, application/javascript",
            "X-CSRF-Token": csrfToken,
            "X-Requested-With": "XMLHttpRequest",
          },
          body,
          redirect: "manual",
        });
        return { kind: "response", status: response.status, ok: response.ok } as const;
      },
      {
        date: payment.date,
        description: payment.description,
        amount: payment.amount,
        subAccountId: subAccountIdHash,
      },
    );
  } catch {
    throw new Error("Could not submit a PASELI payment to Money Forward.");
  }

  if (result.kind === "invalid_form") {
    throw new Error("Money Forward payment form is unavailable.");
  }
  if (result.kind === "missing_csrf") {
    throw new Error("Money Forward CSRF token is unavailable.");
  }
  if (!result.ok) {
    throw new Error(`Money Forward rejected a PASELI payment (HTTP ${result.status}).`);
  }
}

function isPaseliAccountLabel(label: string): boolean {
  return label.normalize("NFKC").toLowerCase().includes("paseli");
}

export async function readPaseliChargeRowState(
  page: Page,
  mfId: string,
): Promise<{
  found: boolean;
  isManual: boolean;
  isExcluded: boolean;
  isTransfer: boolean;
  hasTransferTarget: boolean;
  canSwitchToTransfer: boolean;
}> {
  try {
    return await page.evaluate((id) => {
      const row = document.querySelector<HTMLElement>(`#js-transaction-${CSS.escape(id)}`);
      if (!row) {
        return {
          found: false,
          isManual: false,
          isExcluded: false,
          isTransfer: false,
          hasTransferTarget: false,
          canSwitchToTransfer: false,
        };
      }
      const targetMarker = row.querySelector(`#change_act_type_${CSS.escape(id)}`);
      const transferBox = row.querySelector(".transfer_account_box");
      return {
        found: true,
        isManual: row.querySelector("a[data-method='delete']") !== null,
        isExcluded: row.classList.contains("mf-grayout"),
        isTransfer: targetMarker !== null || transferBox !== null,
        hasTransferTarget: transferBox !== null && targetMarker === null,
        canSwitchToTransfer: row.querySelector(".js-switch-transfer") !== null,
      };
    }, mfId);
  } catch {
    throw new Error("Could not inspect a Money Forward transaction row.");
  }
}

export async function switchPaseliChargeToTransfer(page: Page, mfId: string): Promise<void> {
  try {
    const row = page.locator(`#js-transaction-${mfId}`);
    await row.locator(".js-switch-transfer").click();
    await page.locator(`.js-transfer-switch-dialog-btn-proceed[href$='&id=${mfId}']`).click();
  } catch {
    throw new Error("Could not change a PASELI charge to a transfer.");
  }
}

export async function openPaseliTransferEditor(page: Page, mfId: string): Promise<void> {
  try {
    await page.locator(`#change_act_type_${mfId}`).click();
    await page.locator("#user_asset_act_partner_account_id_hash").waitFor({ state: "visible" });
  } catch {
    throw new Error("Could not open the Money Forward transfer destination form.");
  }
}

async function readTransferAccountOptions(page: Page): Promise<AccountOption[]> {
  try {
    const options = await page.evaluate(() => {
      const select = document.querySelector<HTMLSelectElement>(
        "#user_asset_act_partner_account_id_hash",
      );
      if (!select) return null;
      return Array.from(select.options).map((option) => ({
        value: option.value,
        label: option.textContent ?? "",
      }));
    });
    if (!options) throw new Error("missing options");
    return options;
  } catch {
    throw new Error("Could not read Money Forward transfer destination options.");
  }
}

export async function getPaseliTransferAccountHash(page: Page): Promise<string> {
  const options = await readTransferAccountOptions(page);
  const paseliOptions = options.filter((option) => isPaseliAccountLabel(option.label));
  if (
    paseliOptions.length !== 1 ||
    !paseliOptions[0] ||
    !paseliOptions[0].value ||
    paseliOptions[0].value === "0"
  ) {
    throw new Error("Exactly one PASELI transfer destination must be available.");
  }
  return paseliOptions[0].value;
}

export async function submitPaseliTransferTarget(page: Page, accountHash: string): Promise<void> {
  try {
    const transferOptionsResponse = page.waitForResponse(
      (response) =>
        response.url().includes("/cf/fetch_transfer") && response.request().method() === "POST",
    );
    await page.locator("#user_asset_act_partner_account_id_hash").selectOption(accountHash);
    const response = await transferOptionsResponse;
    if (!response.ok()) throw new Error("transfer options request failed");
    await page.locator("#submit-button_type").click();
  } catch {
    throw new Error("Could not save the Money Forward transfer destination.");
  }
}

export async function isPaseliTransferTarget(page: Page, mfId: string): Promise<boolean> {
  try {
    return await page.evaluate((id) => {
      const row = document.querySelector<HTMLElement>(`#js-transaction-${CSS.escape(id)}`);
      const target = row?.querySelector(".transfer_account_box");
      if (!row || !target) return false;
      return (
        !row.querySelector(`#change_act_type_${CSS.escape(id)}`) &&
        (target.textContent ?? "").normalize("NFKC").toLowerCase().includes("paseli")
      );
    }, mfId);
  } catch {
    throw new Error("Could not verify the Money Forward transfer destination.");
  }
}
