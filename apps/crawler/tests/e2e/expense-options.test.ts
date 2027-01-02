import type { Browser, BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readExpenseOptions } from "../../src/expense-options.js";
import { launchLoggedInContext, withNewPage } from "./helpers.js";

let browser: Browser;
let context: BrowserContext;

beforeAll(async () => {
  ({ browser, context } = await launchLoggedInContext());
});

afterAll(async () => {
  await context?.close();
  await browser?.close();
});

describe("expense options", () => {
  // Assert booleans only: a failure message must not print real names or balances.
  test("reads spending source names and expense categories from the forms", async () => {
    await withNewPage(context, async (page) => {
      const { sources, categories } = await readExpenseOptions(page);

      expect(sources.length > 0).toBe(true);
      expect(sources.every((name) => name.length > 0 && !/円[)）]$/.test(name))).toBe(true);
      expect(categories.length > 0).toBe(true);
      expect(categories.every((item) => item.category && item.subCategory)).toBe(true);
    });
  });
});
