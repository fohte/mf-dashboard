import type { Page } from "playwright";
import type { ImportedTransaction } from "./api.js";
import { containsAccount, type ImportedChargeRowState } from "./transfer.js";

export interface AccountOption {
  value: string;
  label: string;
}

async function readSpendingSourceOptions(page: Page): Promise<AccountOption[]> {
  let accountOptions: AccountOption[] | null;
  try {
    accountOptions = await page.evaluate(() => {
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
  if (!accountOptions) throw new Error("Money Forward payment form is unavailable.");
  return accountOptions;
}

function normalizeAccount(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

function startsWithAccountName(label: string, account: string): boolean {
  const normalizedLabel = normalizeAccount(label);
  const normalizedAccount = normalizeAccount(account);
  return (
    normalizedLabel.startsWith(normalizedAccount) &&
    normalizedLabel.slice(normalizedAccount.length).trimStart().startsWith("(")
  );
}

export function selectImportedAccountHash(
  accountOptions: readonly AccountOption[],
  account: string,
): string {
  const importedOptions = accountOptions.filter((option) =>
    startsWithAccountName(option.label, account),
  );
  if (
    importedOptions.length !== 1 ||
    !importedOptions[0] ||
    !importedOptions[0].value ||
    importedOptions[0].value === "0"
  ) {
    throw new Error("Exactly one source account must be available as a spending source.");
  }
  return importedOptions[0].value;
}

export async function getImportedAccountHash(page: Page, account: string): Promise<string> {
  return selectImportedAccountHash(await readSpendingSourceOptions(page), account);
}

export function assertImportedAccountOptionsAvailable(
  accountOptions: readonly AccountOption[],
  account: string,
): void {
  selectImportedAccountHash(accountOptions, account);
  selectImportedTransferAccountHash(accountOptions, account);
}

export async function assertImportedAccountsAvailable(page: Page, account: string): Promise<void> {
  assertImportedAccountOptionsAvailable(await readSpendingSourceOptions(page), account);
}

async function actAndExpectOk(
  page: Page,
  matches: Parameters<Page["waitForResponse"]>[0],
  act: () => Promise<unknown>,
  messages: { failed: string; rejected: string },
): Promise<Awaited<ReturnType<Page["waitForResponse"]>>> {
  let response: Awaited<ReturnType<Page["waitForResponse"]>>;
  try {
    [response] = await Promise.all([page.waitForResponse(matches), act()]);
  } catch {
    throw new Error(messages.failed);
  }
  if (!response.ok()) {
    throw new Error(`${messages.rejected} (HTTP ${response.status()}).`);
  }
  return response;
}

export async function submitImportedPayment(
  page: Page,
  payment: Pick<ImportedTransaction, "date" | "description" | "amount">,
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
    throw new Error("Could not submit a source payment to Money Forward.");
  }

  if (result.kind === "invalid_form") {
    throw new Error("Money Forward payment form is unavailable.");
  }
  if (result.kind === "missing_csrf") {
    throw new Error("Money Forward CSRF token is unavailable.");
  }
  if (!result.ok) {
    throw new Error(`Money Forward rejected a source payment (HTTP ${result.status}).`);
  }
}

export async function readImportedChargeRowState(
  page: Page,
  mfId: string,
): Promise<ImportedChargeRowState> {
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
      const targetMarker = document.querySelector(`#change_act_type_${CSS.escape(id)}`);
      const transferBox = row.querySelector(".transfer_account_box");
      return {
        found: true,
        isManual: row.querySelector("a[data-method='delete']") !== null,
        isExcluded: row.classList.contains("mf-grayout"),
        isTransfer: targetMarker !== null || transferBox !== null,
        hasTransferTarget: transferBox !== null && targetMarker === null,
        canSwitchToTransfer:
          row.querySelector(".js-switch-transfer[data-link*='change_type=enable_transfer']") !==
          null,
      };
    }, mfId);
  } catch {
    throw new Error("Could not inspect a Money Forward transaction row.");
  }
}

export async function switchImportedChargeToTransfer(page: Page, mfId: string): Promise<void> {
  try {
    const row = page.locator(`#js-transaction-${mfId}`);
    await row.locator(".js-switch-transfer[data-link*='change_type=enable_transfer']").click();
  } catch {
    throw new Error("Could not change a source charge to a transfer.");
  }
  await actAndExpectOk(
    page,
    (candidate) => candidate.url().includes("/cf/") && candidate.request().method() === "PUT",
    () => page.locator(`.js-transfer-switch-dialog-btn-proceed[href$='&id=${mfId}']`).click(),
    {
      failed: "Could not change a source charge to a transfer.",
      rejected: "Money Forward rejected the transfer type change",
    },
  );
}

export async function openImportedTransferEditor(page: Page, mfId: string): Promise<void> {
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

export function selectImportedTransferAccountHash(
  options: readonly AccountOption[],
  account: string,
): string {
  const importedOptions = options.filter((option) => containsAccount(option.label, account));
  if (
    importedOptions.length !== 1 ||
    !importedOptions[0] ||
    !importedOptions[0].value ||
    importedOptions[0].value === "0"
  ) {
    throw new Error("Exactly one source transfer destination must be available.");
  }
  return importedOptions[0].value;
}

export async function getImportedTransferAccountHash(page: Page, account: string): Promise<string> {
  return selectImportedTransferAccountHash(await readTransferAccountOptions(page), account);
}

export async function submitImportedTransferTarget(page: Page, accountHash: string): Promise<void> {
  const optionsResponse = await actAndExpectOk(
    page,
    (response) =>
      response.url().includes("/cf/fetch_transfer") && response.request().method() === "POST",
    () => page.locator("#user_asset_act_partner_account_id_hash").selectOption(accountHash),
    {
      failed: "Could not load Money Forward transfer destination options.",
      rejected: "Money Forward rejected transfer destination options",
    },
  );
  try {
    const responseFailure = await optionsResponse.finished();
    if (responseFailure) throw responseFailure;
  } catch {
    throw new Error("Money Forward transfer destination options response did not finish.");
  }
  try {
    await page
      .locator("[name='user_asset_act[partner_sub_account_id_hash]']")
      .first()
      .waitFor({ state: "attached" });
    // The form has no reliable DOM signal that dependent account options have finished updating.
    await page.waitForTimeout(2000);
  } catch {
    throw new Error("Money Forward transfer subaccount options did not become available.");
  }

  await actAndExpectOk(
    page,
    (response) => response.url().includes("/cf/update") && response.request().method() === "POST",
    () => page.locator("#submit-button_type").click(),
    {
      failed: "Could not submit the Money Forward transfer destination.",
      rejected: "Money Forward rejected the transfer destination",
    },
  );
}

export async function isImportedTransferTarget(
  page: Page,
  mfId: string,
  account: string,
): Promise<boolean> {
  try {
    return await page.evaluate((id) => {
      const row = document.querySelector<HTMLElement>(`#js-transaction-${CSS.escape(id)}`);
      const target = row?.querySelector(".transfer_account_box");
      if (!row || !target) return false;
      return (
        !document.querySelector(`#change_act_type_${CSS.escape(id)}`) &&
        containsAccount(target.textContent ?? "", account)
      );
    }, mfId);
  } catch {
    throw new Error("Could not verify the Money Forward transfer destination.");
  }
}
