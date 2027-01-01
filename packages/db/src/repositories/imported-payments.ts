import { and, eq, isNull } from "drizzle-orm";
import type { Db, DbExecutor } from "../index";
import { schema } from "../index";
import { now } from "../utils";

export interface ImportedPaymentMapping {
  sourceTransactionId: number;
  moneyForwardTransactionId: string | null;
  paymentDate: string;
  paymentDescription: string;
  paymentAmount: number;
}

export async function getImportedPaymentMappings(db: Db): Promise<ImportedPaymentMapping[]> {
  return db
    .select({
      sourceTransactionId: schema.importedPayments.sourceTransactionId,
      moneyForwardTransactionId: schema.importedPayments.moneyForwardTransactionId,
      paymentDate: schema.importedPayments.paymentDate,
      paymentDescription: schema.importedPayments.paymentDescription,
      paymentAmount: schema.importedPayments.paymentAmount,
    })
    .from(schema.importedPayments)
    .orderBy(schema.importedPayments.sourceTransactionId)
    .all();
}

export async function recordImportedPaymentMappings(
  db: DbExecutor,
  mappings: readonly ImportedPaymentMapping[],
): Promise<void> {
  if (mappings.length === 0) return;

  const timestamp = now();
  await db
    .insert(schema.importedPayments)
    .values(
      mappings.map((mapping) => ({
        ...mapping,
        createdAt: timestamp,
        updatedAt: timestamp,
      })),
    )
    .onConflictDoNothing()
    .run();
}

export async function confirmImportedPaymentMapping(
  db: DbExecutor,
  sourceTransactionId: number,
  moneyForwardTransactionId: string,
): Promise<void> {
  const updated = await db
    .update(schema.importedPayments)
    .set({ moneyForwardTransactionId, updatedAt: now() })
    .where(
      and(
        eq(schema.importedPayments.sourceTransactionId, sourceTransactionId),
        isNull(schema.importedPayments.moneyForwardTransactionId),
      ),
    )
    .returning({ sourceTransactionId: schema.importedPayments.sourceTransactionId })
    .all();

  if (updated.length !== 1) {
    throw new Error("Could not confirm the pending source payment mapping.");
  }
}
