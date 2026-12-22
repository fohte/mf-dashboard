import { describe, expect, test } from "vitest";
import { fitCategoriesWithinTotal, limitMonthlyAssetChange } from "./asset-history";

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

describe("limitMonthlyAssetChange", () => {
  test("keeps a proposed monthly change when the minimum remains satisfied", () => {
    expect(limitMonthlyAssetChange(100, 10, 20)).toBe(10);
  });

  test("limits a decrease to the amount above the minimum", () => {
    expect(limitMonthlyAssetChange(100, 100, 20)).toBe(80);
  });

  test("keeps asset growth when the proposed change is negative", () => {
    expect(limitMonthlyAssetChange(100, -20, 20)).toBe(-20);
  });
});
