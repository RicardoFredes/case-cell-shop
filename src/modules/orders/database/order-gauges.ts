import { eq, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import { orders } from './orders.schema.js';

/** Orders whose invoice outcome is still unknown: the reconciliation backlog. */
export async function countReconcilingOrders(db: AppDatabase): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(orders)
    .where(eq(orders.status, 'RECONCILING'));
  return row?.count ?? 0;
}
