import { describe, expect, test } from "vitest";
import { fitCategoriesWithinTotal, scaleMonthlyAssetChanges } from "./asset-history";

describe("fitCategoriesWithinTotal", () => {
  test("keeps category amounts unchanged when their sum is below or equal to the total", () => {
    expect(fitCategoriesWithinTotal(20, [4, 5])).toEqual([4, 5]);
    expect(fitCategoriesWithinTotal(9, [4, 5])).toEqual([4, 5]);
  });

  test("scales overflowing categories to the total without losing units", () => {
    const amounts = fitCategoriesWithinTotal(100, [40, 70]);

    expect(amounts).toEqual([36, 64]);
    expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(100);
  });

  test("returns zero categories when the total is zero", () => {
    expect(fitCategoriesWithinTotal(0, [4, 5])).toEqual([0, 0]);
  });
});

describe("scaleMonthlyAssetChanges", () => {
  test("keeps changes when the maximum drawdown stays above the floor", () => {
    expect(scaleMonthlyAssetChanges(100, [10, 20], 0.4)).toEqual([10, 20]);
  });

  test("scales the full series by one factor when its drawdown exceeds the floor", () => {
    expect(scaleMonthlyAssetChanges(100, [80, 20], 0.4)).toEqual([48, 12]);
  });

  test("scales by the largest intermediate drawdown, not the net change", () => {
    expect(scaleMonthlyAssetChanges(100, [-50, 80], 0.4)).toEqual([-37.5, 60]);
  });

  test("preserves the shape of increases and decreases", () => {
    expect(scaleMonthlyAssetChanges(100, [60, -20, 80], 0.4)).toEqual([30, -10, 40]);
  });
});
