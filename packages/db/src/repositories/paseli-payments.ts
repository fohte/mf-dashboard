import { and, eq, isNull } from "drizzle-orm";
import type { Db, DbExecutor } from "../index";
import { schema } from "../index";
import { now } from "../utils";

export interface PaseliPaymentMapping {
  crawlersTransactionId: number;
  moneyForwardTransactionId: string | null;
  paymentDate: string;
  paymentDescription: string;
  paymentAmount: number;
}

export async function getPaseliPaymentMappings(db: Db): Promise<PaseliPaymentMapping[]> {
  return db
    .select({
      crawlersTransactionId: schema.paseliPayments.crawlersTransactionId,
      moneyForwardTransactionId: schema.paseliPayments.moneyForwardTransactionId,
      paymentDate: schema.paseliPayments.paymentDate,
      paymentDescription: schema.paseliPayments.paymentDescription,
      paymentAmount: schema.paseliPayments.paymentAmount,
    })
    .from(schema.paseliPayments)
    .orderBy(schema.paseliPayments.crawlersTransactionId)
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

export async function confirmPaseliPaymentMapping(
  db: DbExecutor,
  crawlersTransactionId: number,
  moneyForwardTransactionId: string,
): Promise<void> {
  const updated = await db
    .update(schema.paseliPayments)
    .set({ moneyForwardTransactionId, updatedAt: now() })
    .where(
      and(
        eq(schema.paseliPayments.crawlersTransactionId, crawlersTransactionId),
        isNull(schema.paseliPayments.moneyForwardTransactionId),
      ),
    )
    .returning({ crawlersTransactionId: schema.paseliPayments.crawlersTransactionId })
    .all();

  if (updated.length !== 1) {
    throw new Error("Could not confirm the pending PASELI payment mapping.");
  }
}
