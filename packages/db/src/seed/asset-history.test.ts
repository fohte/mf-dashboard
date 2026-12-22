import { describe, expect, test } from "vitest";
import { fitCategoriesWithinTotal } from "./asset-history";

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
