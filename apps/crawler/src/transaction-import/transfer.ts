import type { ImportedChargeCandidateRow } from "@mf-dashboard/db/repository/transactions";

export interface ImportedChargeRowState {
  found: boolean;
  isManual: boolean;
  isExcluded: boolean;
  isTransfer: boolean;
  hasTransferTarget: boolean;
  canSwitchToTransfer: boolean;
}

export type ImportedChargeAction = "skip" | "switch-and-set-target" | "set-target" | "already-set";

export function normalizeAccountName(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

export function containsAccount(text: string, account: string): boolean {
  return normalizeAccountName(text).includes(normalizeAccountName(account));
}

export function selectImportedChargeCandidates(
  rows: readonly ImportedChargeCandidateRow[],
  fromDate: string,
  oldestHistoryDate: string,
  account: string,
): ImportedChargeCandidateRow[] {
  const oldestDate = fromDate > oldestHistoryDate ? fromDate : oldestHistoryDate;
  return rows.filter((row) => {
    if (row.date < oldestDate || !row.description || !containsAccount(row.description, account)) {
      return false;
    }

    if (row.type === "transfer") {
      return (
        row.transferTargetAccountId === null ||
        (row.accountId === null && row.transferTargetAccountId !== null)
      );
    }
    return (
      row.type === "expense" &&
      !row.isTransfer &&
      !row.isExcludedFromCalculation &&
      row.accountId !== null &&
      row.accountName !== null &&
      !containsAccount(row.accountName, account)
    );
  });
}

export function getImportedChargeAction(state: ImportedChargeRowState): ImportedChargeAction {
  if (!state.found || state.isManual) return "skip";
  if (state.isTransfer) return state.hasTransferTarget ? "already-set" : "set-target";
  if (state.isExcluded) return "skip";
  if (state.canSwitchToTransfer) return "switch-and-set-target";
  return "skip";
}
