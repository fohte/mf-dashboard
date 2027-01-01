import type { ImportedChargeCandidateRow } from "@mf-dashboard/db/repository/transactions";
import { describe, expect, test } from "vitest";
import { getImportedChargeAction, selectImportedChargeCandidates } from "./transfer.js";

function row(overrides: Partial<ImportedChargeCandidateRow> = {}): ImportedChargeCandidateRow {
  return {
    mfId: "mf-a",
    date: "2025-03-12",
    description: "Example Pay Charge",
    type: "expense",
    isTransfer: false,
    isExcludedFromCalculation: false,
    accountId: 1,
    accountName: "Card A",
    transferTargetAccountId: null,
    ...overrides,
  };
}

describe("selectImportedChargeCandidates", () => {
  test("uses the account value literally when matching descriptions and account names", () => {
    const candidates = selectImportedChargeCandidates(
      [
        row({ mfId: "mf-a", description: "Example.* Pay charge", accountName: "Card A" }),
        row({ mfId: "mf-b", description: "ExampleZZ Pay charge", accountName: "Card A" }),
        row({ mfId: "mf-c", description: "Example Pay charge", accountName: "Example Pay Card" }),
      ],
      "2025-01-01",
      "2025-02-01",
      "Example.* Pay",
    );

    expect(candidates.map(({ mfId }) => mfId)).toEqual(["mf-a"]);
  });

  test("selects eligible expenses and transfers with an unresolved target", () => {
    const candidates = selectImportedChargeCandidates(
      [
        row(),
        row({ mfId: "mf-b", type: "transfer", isTransfer: true }),
        row({ mfId: "mf-c", type: "transfer", isTransfer: true, transferTargetAccountId: 2 }),
        row({ mfId: "mf-h", isExcludedFromCalculation: true }),
        row({
          mfId: "mf-d",
          type: "transfer",
          isTransfer: true,
          accountId: null,
          transferTargetAccountId: 2,
        }),
        row({ mfId: "mf-e", accountId: null }),
        row({ mfId: "mf-f", accountName: "Example Pay Wallet" }),
        row({ mfId: "mf-g", description: "Other charge" }),
      ],
      "2025-01-01",
      "2025-02-01",
      "Example Pay",
    );

    expect(candidates.map(({ mfId }) => mfId)).toEqual(["mf-a", "mf-b", "mf-d"]);
  });

  test("keeps a configured transfer candidate when its account is unresolved in the database", () => {
    expect(
      selectImportedChargeCandidates(
        [
          row({
            type: "transfer",
            isTransfer: true,
            accountId: null,
            transferTargetAccountId: 2,
          }),
        ],
        "2025-01-01",
        "2025-02-01",
        "Example Pay",
      ),
    ).toHaveLength(1);
  });

  test("uses the later of the history range and crawler's oldest date", () => {
    expect(
      selectImportedChargeCandidates(
        [row({ date: "2025-01-15" }), row({ mfId: "mf-b", date: "2025-02-01" })],
        "2025-01-01",
        "2025-02-01",
        "Example Pay",
      ).map(({ mfId }) => mfId),
    ).toEqual(["mf-b"]);
  });
});

describe("getImportedChargeAction", () => {
  const state = {
    found: true,
    isManual: false,
    isExcluded: false,
    isTransfer: false,
    hasTransferTarget: false,
    canSwitchToTransfer: true,
  };

  test("switches an ordinary charge and sets its target", () => {
    expect(getImportedChargeAction(state)).toBe("switch-and-set-target");
  });

  test("sets only the target for an unresolved transfer", () => {
    expect(
      getImportedChargeAction({ ...state, isTransfer: true, canSwitchToTransfer: false }),
    ).toBe("set-target");
  });

  test("skips manual, excluded expenses, and missing rows", () => {
    expect(getImportedChargeAction({ ...state, isManual: true })).toBe("skip");
    expect(getImportedChargeAction({ ...state, isExcluded: true })).toBe("skip");
    expect(getImportedChargeAction({ ...state, found: false })).toBe("skip");
  });

  test("resumes unresolved and recognizes resolved transfers despite their excluded appearance", () => {
    expect(
      getImportedChargeAction({
        ...state,
        isExcluded: true,
        isTransfer: true,
      }),
    ).toBe("set-target");
    expect(
      getImportedChargeAction({
        ...state,
        isExcluded: true,
        isTransfer: true,
        hasTransferTarget: true,
      }),
    ).toBe("already-set");
  });
});
