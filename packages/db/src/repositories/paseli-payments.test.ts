import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { closeTestDb, createTestDb, resetTestDb } from "../test-helpers";
import {
  confirmPaseliPaymentMapping,
  getPaseliPaymentMappings,
  recordPaseliPaymentMappings,
} from "./paseli-payments";

let db: Awaited<ReturnType<typeof createTestDb>>;

beforeAll(async () => {
  db = await createTestDb();
});

beforeEach(async () => {
  await resetTestDb(db);
});

afterAll(() => closeTestDb(db));

describe("PASELI payment mappings", () => {
  test("records source IDs with their Money Forward transaction IDs", async () => {
    await recordPaseliPaymentMappings(db, [
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-a" },
      { crawlersTransactionId: 102, moneyForwardTransactionId: "mf-transaction-b" },
    ]);

    await expect(getPaseliPaymentMappings(db)).resolves.toEqual([
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-a" },
      { crawlersTransactionId: 102, moneyForwardTransactionId: "mf-transaction-b" },
    ]);
  });

  test("keeps the first mapping when the same source ID is recorded again", async () => {
    await recordPaseliPaymentMappings(db, [
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-a" },
    ]);
    await recordPaseliPaymentMappings(db, [
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-c" },
    ]);

    await expect(getPaseliPaymentMappings(db)).resolves.toEqual([
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-a" },
    ]);
  });

  test("does not map one Money Forward transaction to multiple source IDs", async () => {
    await recordPaseliPaymentMappings(db, [
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-a" },
    ]);
    await recordPaseliPaymentMappings(db, [
      { crawlersTransactionId: 102, moneyForwardTransactionId: "mf-transaction-a" },
    ]);

    await expect(getPaseliPaymentMappings(db)).resolves.toEqual([
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-a" },
    ]);
  });

  test("persists an accepted payment as pending and confirms it with the Money Forward ID", async () => {
    await recordPaseliPaymentMappings(db, [
      { crawlersTransactionId: 101, moneyForwardTransactionId: null },
    ]);
    await recordPaseliPaymentMappings(db, [
      { crawlersTransactionId: 102, moneyForwardTransactionId: null },
    ]);

    await confirmPaseliPaymentMapping(db, 101, "mf-transaction-a");

    await expect(getPaseliPaymentMappings(db)).resolves.toEqual([
      { crawlersTransactionId: 101, moneyForwardTransactionId: "mf-transaction-a" },
      { crawlersTransactionId: 102, moneyForwardTransactionId: null },
    ]);
  });

  test("does not confirm a source ID unless it has a pending mapping", async () => {
    await expect(confirmPaseliPaymentMapping(db, 101, "mf-transaction-a")).rejects.toThrow(
      "Could not confirm the pending PASELI payment mapping.",
    );
  });
});
