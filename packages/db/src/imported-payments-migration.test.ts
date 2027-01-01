import { readFile } from "node:fs/promises";
import { createClient } from "@libsql/client";
import { describe, expect, test } from "vitest";

describe("imported payments migration", () => {
  test("preserves existing mappings when the table and source ID are renamed", async () => {
    const client = createClient({ url: ":memory:" });
    try {
      const previousMigration = await readFile(
        new URL("../drizzle/0007_chubby_sabra.sql", import.meta.url),
        "utf8",
      );
      const tableName = previousMigration.match(/CREATE TABLE `([^`]+)`/u)?.[1];
      if (!tableName) throw new Error("The previous migration has no payment mapping table.");

      await client.executeMultiple(previousMigration);
      await client.execute({
        sql: `INSERT INTO \`${tableName}\` VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [17, "mf-test-transaction", "2026-01-10", "Example Shop", 500, "created", "updated"],
      });

      const migration = await readFile(
        new URL("../drizzle/0008_rename_imported_payments.sql", import.meta.url),
        "utf8",
      );
      await client.executeMultiple(migration);

      const result = await client.execute("SELECT * FROM imported_payments");
      expect(result.rows).toEqual([
        {
          source_transaction_id: 17,
          money_forward_transaction_id: "mf-test-transaction",
          payment_date: "2026-01-10",
          payment_description: "Example Shop",
          payment_amount: 500,
          created_at: "created",
          updated_at: "updated",
        },
      ]);
    } finally {
      client.close();
    }
  });
});
