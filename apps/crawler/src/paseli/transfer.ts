import type { PaseliChargeCandidateRow } from "@mf-dashboard/db/repository/transactions";

export interface PaseliChargeRowState {
  found: boolean;
  isManual: boolean;
  isExcluded: boolean;
  isTransfer: boolean;
  hasTransferTarget: boolean;
  canSwitchToTransfer: boolean;
}

export type PaseliChargeAction = "skip" | "switch-and-set-target" | "set-target" | "already-set";

export function containsPaseli(text: string): boolean {
  return text.normalize("NFKC").toLowerCase().includes("paseli");
}

export function selectPaseliChargeCandidates(
  rows: readonly PaseliChargeCandidateRow[],
  fromDate: string,
  oldestHistoryDate: string,
): PaseliChargeCandidateRow[] {
  const oldestDate = fromDate > oldestHistoryDate ? fromDate : oldestHistoryDate;
  return rows.filter((row) => {
    if (row.date < oldestDate || !row.description || !containsPaseli(row.description)) {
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
      !containsPaseli(row.accountName)
    );
  });
}

export function getPaseliChargeAction(state: PaseliChargeRowState): PaseliChargeAction {
  if (!state.found || state.isManual) return "skip";
  if (state.isTransfer) return state.hasTransferTarget ? "already-set" : "set-target";
  if (state.isExcluded) return "skip";
  if (state.canSwitchToTransfer) return "switch-and-set-target";
  return "skip";
}
