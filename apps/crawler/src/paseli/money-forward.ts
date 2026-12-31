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
