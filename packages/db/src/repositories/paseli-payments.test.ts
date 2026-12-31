import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { closeTestDb, createTestDb, resetTestDb } from "../test-helpers";
import { getPaseliPaymentMappings, recordPaseliPaymentMappings } from "./paseli-payments";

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
});
