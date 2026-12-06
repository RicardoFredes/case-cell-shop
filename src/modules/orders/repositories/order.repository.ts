import { and, eq, gte, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../../infra/database/client.js';
import { productStock } from '../../inventory/index.js';
import { orderItems, orders } from '../database/orders.schema.js';
import { type OrderItemRef, OutOfStockError } from '../errors.js';

export type OrderStatus = 'PENDING';
export type Currency = 'BRL';

export type NewOrderItem = { productId: string; quantity: number; unitPriceCents: number };

/** Id, total and prices are already decided by the use case. */
export type NewOrder = { orderId: string; totalCents: number; currency: Currency; items: NewOrderItem[] };

export type PlacedOrder = {
  orderId: string;
  status: OrderStatus;
  totalCents: number;
  currency: Currency;
  createdAt: string;
};

export interface OrderRepository {
  /**
   * Reserves stock for every item and writes the order in a single transaction: all or nothing. If any
   * item lacks stock, throws `OutOfStockError` and nothing is reserved or written.
   */
  placeOrder(order: NewOrder): Promise<PlacedOrder>;
}

/**
 * Documented boundary exception: writes to the inventory module's `product_stock` through its public
 * schema. Reservation and order must be atomic, and a transaction cannot span modules.
 */
export class DrizzleOrderRepository implements OrderRepository {
  constructor(private readonly db: AppDatabase) {}

  async placeOrder(order: NewOrder): Promise<PlacedOrder> {
    return this.db.transaction(async (tx) => {
      // Fixed order by productId: orders (A, B) and (B, A) lock rows in the same order, so no deadlock.
      const itemsInLockOrder = order.items
        .map((item, index) => ({ item, index }))
        .sort((a, b) => compareIds(a.item.productId, b.item.productId));

      const unavailable: OrderItemRef[] = [];
      for (const { item, index } of itemsInLockOrder) {
        // Condition and write in the same statement: the database locks the row and decides. Never read the
        // balance and then write (check-then-act). No affected row = not enough stock or no stock row.
        const reserved = await tx
          .update(productStock)
          .set({ available: sql`${productStock.available} - ${item.quantity}`, updatedAt: sql`now()` })
          .where(and(eq(productStock.productId, item.productId), gte(productStock.available, item.quantity)))
          .returning({ productId: productStock.productId });
        if (reserved.length === 0) unavailable.push({ index, productId: item.productId });
      }
      // Throwing inside the transaction rolls back the reservations already made.
      if (unavailable.length > 0) throw new OutOfStockError(unavailable.sort((a, b) => a.index - b.index));

      const [created] = await tx
        .insert(orders)
        .values({
          id: order.orderId,
          status: 'PENDING',
          totalCents: order.totalCents,
          currency: order.currency,
        })
        .returning({ createdAt: orders.createdAt });
      await tx.insert(orderItems).values(order.items.map((item) => ({ orderId: order.orderId, ...item })));

      return {
        orderId: order.orderId,
        status: 'PENDING',
        totalCents: order.totalCents,
        currency: order.currency,
        createdAt: (created?.createdAt ?? new Date()).toISOString(),
      };
    });
  }
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
