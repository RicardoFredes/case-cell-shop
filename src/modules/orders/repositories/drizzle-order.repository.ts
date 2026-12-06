import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, isNull, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import { isUniqueViolation } from '@/infra/database/errors.js';
import { outboxEvents } from '@/infra/database/outbox.schema.js';
import { productStock } from '@/modules/inventory/index.js';
import { orderItems, orders } from '@/modules/orders/database/orders.schema.js';
import { IdempotencyKeyReusedError, type OrderItemRef, OutOfStockError } from '@/modules/orders/errors.js';
import { ORDER_PLACED, type OrderPlacedEvent } from '@/modules/orders/events/order-placed.event.js';
import type { OrderStatus } from '@/modules/orders/order-status.js';
import { compareStrings } from '@/shared/collections/compare.js';
import type {
  NewOrder,
  OrderRepository,
  PlacedOrder,
  PlaceOrderResult,
  StoredOrder,
} from './order.repository.js';

/**
 * Documented boundary exception: writes to the inventory module's `product_stock` through its public
 * schema. Reservation and order must be atomic, and a transaction cannot span modules.
 */
export class DrizzleOrderRepository implements OrderRepository {
  constructor(private readonly db: AppDatabase) {}

  async findById(orderId: string): Promise<PlacedOrder | null> {
    const [row] = await this.db.select(placedOrderColumns).from(orders).where(eq(orders.id, orderId));
    return row ? toPlacedOrder(row) : null;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<StoredOrder | null> {
    const [row] = await this.db
      .select({ ...placedOrderColumns, requestHash: orders.requestHash })
      .from(orders)
      .where(eq(orders.idempotencyKey, idempotencyKey));
    return row ? { ...toPlacedOrder(row), requestHash: row.requestHash } : null;
  }

  async placeOrder(order: NewOrder): Promise<PlaceOrderResult> {
    try {
      return { ...(await this.reserveAndInsert(order)), replayed: false };
    } catch (err) {
      // A request with the same key committed first: the unique index made this transaction wait for it and
      // then fail on the order insert, before reserving anything; the transaction is already rolled back.
      if (!isUniqueViolation(err)) throw err;
      const existing = await this.findByIdempotencyKey(order.idempotencyKey);
      if (!existing) throw err;
      if (existing.requestHash !== order.requestHash) throw new IdempotencyKeyReusedError();
      const { requestHash: _, ...stored } = existing;
      return { order: stored, replayed: true };
    }
  }

  async claimInvoicing(orderId: string): Promise<boolean> {
    const claimed = await this.db
      .update(orders)
      .set({ invoicingStartedAt: sql`now()` })
      .where(and(eq(orders.id, orderId), eq(orders.status, 'PENDING'), isNull(orders.invoicingStartedAt)))
      .returning({ id: orders.id });
    return claimed.length > 0;
  }

  async markInvoiced(orderId: string, invoiceId: string): Promise<boolean> {
    return this.transitionFromPending(this.db, orderId, { status: 'INVOICED', invoiceId });
  }

  async markReconciling(orderId: string, reason: string): Promise<boolean> {
    return this.transitionFromPending(this.db, orderId, { status: 'RECONCILING', statusReason: reason });
  }

  async markFailed(orderId: string, reason: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // The conditional update locks the order row: a concurrent call waits, then sees FAILED and changes
      // nothing, so the stock goes back once.
      const changed = await this.transitionFromPending(tx, orderId, {
        status: 'FAILED',
        statusReason: reason,
      });
      if (!changed) return false;

      // Same lock order as the reservation (by productId), so it cannot deadlock with a checkout.
      const items = await tx
        .select({ productId: orderItems.productId, quantity: orderItems.quantity })
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId))
        .orderBy(asc(orderItems.productId));
      for (const item of items) {
        await tx
          .update(productStock)
          .set({ available: sql`${productStock.available} + ${item.quantity}`, updatedAt: sql`now()` })
          .where(eq(productStock.productId, item.productId));
      }
      return true;
    });
  }

  private async transitionFromPending(
    db: Pick<AppDatabase, 'update'>,
    orderId: string,
    changes: { status: Exclude<OrderStatus, 'PENDING'>; invoiceId?: string; statusReason?: string },
  ): Promise<boolean> {
    const changed = await db
      .update(orders)
      .set(changes)
      .where(and(eq(orders.id, orderId), eq(orders.status, 'PENDING')))
      .returning({ id: orders.id });
    return changed.length > 0;
  }

  private async reserveAndInsert(order: NewOrder): Promise<{ order: PlacedOrder; eventId: string }> {
    return this.db.transaction(async (tx) => {
      // The order row goes first: a duplicate key fails here, before any stock row is locked.
      const [created] = await tx
        .insert(orders)
        .values({
          id: order.orderId,
          status: 'PENDING',
          totalCents: order.totalCents,
          currency: order.currency,
          idempotencyKey: order.idempotencyKey,
          requestHash: order.requestHash,
        })
        .returning({ createdAt: orders.createdAt });

      // Fixed order by productId: orders (A, B) and (B, A) lock rows in the same order, so no deadlock.
      const itemsInLockOrder = order.items
        .map((item, index) => ({ item, index }))
        .sort((a, b) => compareStrings(a.item.productId, b.item.productId));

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

      await tx.insert(orderItems).values(order.items.map((item) => ({ orderId: order.orderId, ...item })));

      const createdAt = (created?.createdAt ?? new Date()).toISOString();
      const event: OrderPlacedEvent = {
        eventId: randomUUID(),
        type: ORDER_PLACED,
        version: 1,
        occurredAt: createdAt,
        orderId: order.orderId,
        totalCents: order.totalCents,
        currency: order.currency,
        items: order.items,
      };
      // Same transaction as the order: committed together or not at all, so no order is left without its
      // event and no event points to an order that does not exist.
      await tx.insert(outboxEvents).values({
        id: event.eventId,
        type: event.type,
        aggregateId: order.orderId,
        payload: event,
        correlationId: order.correlationId,
      });

      return {
        order: {
          orderId: order.orderId,
          status: 'PENDING',
          totalCents: order.totalCents,
          currency: order.currency,
          createdAt,
        },
        eventId: event.eventId,
      };
    });
  }
}

const placedOrderColumns = {
  orderId: orders.id,
  status: orders.status,
  totalCents: orders.totalCents,
  currency: orders.currency,
  createdAt: orders.createdAt,
};

function toPlacedOrder(row: Omit<PlacedOrder, 'createdAt'> & { createdAt: Date }): PlacedOrder {
  return {
    orderId: row.orderId,
    status: row.status,
    totalCents: row.totalCents,
    currency: row.currency,
    createdAt: row.createdAt.toISOString(),
  };
}
