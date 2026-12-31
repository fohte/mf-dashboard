import type { PaseliChargeCandidateRow } from "@mf-dashboard/db/repository/transactions";
import { describe, expect, test } from "vitest";
import { getPaseliChargeAction, selectPaseliChargeCandidates } from "./transfer.js";

function row(overrides: Partial<PaseliChargeCandidateRow> = {}): PaseliChargeCandidateRow {
  return {
    mfId: "mf-a",
    date: "2025-03-12",
    description: "ＰＡＳＥＬＩ Charge",
    type: "expense",
    isTransfer: false,
    isExcludedFromCalculation: false,
    accountId: 1,
    accountName: "Card A",
    transferTargetAccountId: null,
    ...overrides,
  };
}

describe("selectPaseliChargeCandidates", () => {
  test("selects eligible expenses and transfers with an unresolved target", () => {
    const candidates = selectPaseliChargeCandidates(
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
        row({ mfId: "mf-f", accountName: "PASELI Wallet" }),
        row({ mfId: "mf-g", description: "Other charge" }),
      ],
      "2025-01-01",
      "2025-02-01",
    );

    expect(candidates.map(({ mfId }) => mfId)).toEqual(["mf-a", "mf-b", "mf-d"]);
  });

  test("keeps a configured transfer candidate when its account is unresolved in the database", () => {
    expect(
      selectPaseliChargeCandidates(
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
      ),
    ).toHaveLength(1);
  });

  test("uses the later of the history range and crawler's oldest date", () => {
    expect(
      selectPaseliChargeCandidates(
        [row({ date: "2025-01-15" }), row({ mfId: "mf-b", date: "2025-02-01" })],
        "2025-01-01",
        "2025-02-01",
      ).map(({ mfId }) => mfId),
    ).toEqual(["mf-b"]);
  });
});

describe("getPaseliChargeAction", () => {
  const state = {
    found: true,
    isManual: false,
    isExcluded: false,
    isTransfer: false,
    hasTransferTarget: false,
    canSwitchToTransfer: true,
  };

  test("switches an ordinary charge and sets its target", () => {
    expect(getPaseliChargeAction(state)).toBe("switch-and-set-target");
  });

  test("sets only the target for an unresolved transfer", () => {
    expect(getPaseliChargeAction({ ...state, isTransfer: true, canSwitchToTransfer: false })).toBe(
      "set-target",
    );
  });

  test("skips manual, excluded expenses, and missing rows", () => {
    expect(getPaseliChargeAction({ ...state, isManual: true })).toBe("skip");
    expect(getPaseliChargeAction({ ...state, isExcluded: true })).toBe("skip");
    expect(getPaseliChargeAction({ ...state, found: false })).toBe("skip");
  });

  test("resumes unresolved and recognizes resolved transfers despite their excluded appearance", () => {
    expect(
      getPaseliChargeAction({
        ...state,
        isExcluded: true,
        isTransfer: true,
      }),
    ).toBe("set-target");
    expect(
      getPaseliChargeAction({
        ...state,
        isExcluded: true,
        isTransfer: true,
        hasTransferTarget: true,
      }),
    ).toBe("already-set");
  });
});
