import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { closeTestDb, createTestDb, resetTestDb } from "../test-helpers";
import {
  confirmImportedPaymentMapping,
  getImportedPaymentMappings,
  recordImportedPaymentMappings,
} from "./imported-payments";

let db: Awaited<ReturnType<typeof createTestDb>>;

function mapping(sourceTransactionId: number, moneyForwardTransactionId: string | null) {
  return {
    sourceTransactionId,
    moneyForwardTransactionId,
    paymentDate: "2025-02-12",
    paymentDescription: "Service A",
    paymentAmount: 120,
  };
}

beforeAll(async () => {
  db = await createTestDb();
});

beforeEach(async () => {
  await resetTestDb(db);
});

afterAll(() => closeTestDb(db));

describe("source payment mappings", () => {
  test("records source IDs with their Money Forward transaction IDs", async () => {
    await recordImportedPaymentMappings(db, [
      mapping(101, "mf-transaction-a"),
      mapping(102, "mf-transaction-b"),
    ]);

    await expect(getImportedPaymentMappings(db)).resolves.toEqual([
      mapping(101, "mf-transaction-a"),
      mapping(102, "mf-transaction-b"),
    ]);
  });

  test("keeps the first mapping when the same source ID is recorded again", async () => {
    await recordImportedPaymentMappings(db, [mapping(101, "mf-transaction-a")]);
    await recordImportedPaymentMappings(db, [mapping(101, "mf-transaction-c")]);

    await expect(getImportedPaymentMappings(db)).resolves.toEqual([
      mapping(101, "mf-transaction-a"),
    ]);
  });

  test("does not map one Money Forward transaction to multiple source IDs", async () => {
    await recordImportedPaymentMappings(db, [mapping(101, "mf-transaction-a")]);
    await recordImportedPaymentMappings(db, [mapping(102, "mf-transaction-a")]);

    await expect(getImportedPaymentMappings(db)).resolves.toEqual([
      mapping(101, "mf-transaction-a"),
    ]);
  });

  test("persists an accepted payment as pending and confirms it with the Money Forward ID", async () => {
    await recordImportedPaymentMappings(db, [mapping(101, null)]);
    await recordImportedPaymentMappings(db, [mapping(102, null)]);

    await confirmImportedPaymentMapping(db, 101, "mf-transaction-a");

    await expect(getImportedPaymentMappings(db)).resolves.toEqual([
      mapping(101, "mf-transaction-a"),
      mapping(102, null),
    ]);
  });

  test("does not confirm a source ID unless it has a pending mapping", async () => {
    await expect(confirmImportedPaymentMapping(db, 101, "mf-transaction-a")).rejects.toThrow(
      "Could not confirm the pending source payment mapping.",
    );
  });
});
