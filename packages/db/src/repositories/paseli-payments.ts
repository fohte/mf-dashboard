import type { Db, DbExecutor } from "../index";
import { schema } from "../index";
import { now } from "../utils";

export interface PaseliPaymentMapping {
  crawlersTransactionId: number;
  moneyForwardTransactionId: string;
}

export async function getPaseliPaymentMappings(db: Db): Promise<PaseliPaymentMapping[]> {
  return db
    .select({
      crawlersTransactionId: schema.paseliPayments.crawlersTransactionId,
      moneyForwardTransactionId: schema.paseliPayments.moneyForwardTransactionId,
    })
    .from(schema.paseliPayments)
    .all();
}

export async function recordPaseliPaymentMappings(
  db: DbExecutor,
  mappings: readonly PaseliPaymentMapping[],
): Promise<void> {
  if (mappings.length === 0) return;

  const timestamp = now();
  await db
    .insert(schema.paseliPayments)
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
