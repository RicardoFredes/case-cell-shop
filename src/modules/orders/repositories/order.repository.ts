import { randomUUID } from 'node:crypto';
import { and, eq, gte, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../../infra/database/client.js';
import { isUniqueViolation } from '../../../infra/database/errors.js';
import { outboxEvents } from '../../../infra/database/outbox.schema.js';
import { compareStrings } from '../../../shared/collections/compare.js';
import { productStock } from '../../inventory/index.js';
import { orderItems, orders } from '../database/orders.schema.js';
import { IdempotencyKeyReusedError, type OrderItemRef, OutOfStockError } from '../errors.js';
import { ORDER_PLACED, type OrderPlacedEvent } from '../events/order-placed.event.js';
import type { OrderStatus } from '../order-status.js';

export type { OrderStatus };
export type Currency = 'BRL';

export type NewOrderItem = { productId: string; quantity: number; unitPriceCents: number };

/** Id, total and prices are already decided by the use case. */
export type NewOrder = {
  orderId: string;
  idempotencyKey: string;
  /** SHA-256 of the validated request body. */
  requestHash: string;
  totalCents: number;
  currency: Currency;
  items: NewOrderItem[];
  /** Of the request that placed the order; travels with the `order.placed` event. */
  correlationId: string;
};

export type PlacedOrder = {
  orderId: string;
  status: OrderStatus;
  totalCents: number;
  currency: Currency;
  createdAt: string;
};

export type StoredOrder = PlacedOrder & { requestHash: string };

/**
 * `replayed`: the key already had an order with the same body, which is returned instead of a new one.
 * Only a new order has an `eventId`: a replay writes no event.
 */
export type PlaceOrderResult =
  | { order: PlacedOrder; replayed: false; eventId: string }
  | { order: PlacedOrder; replayed: true };

export interface OrderRepository {
  findById(orderId: string): Promise<PlacedOrder | null>;

  findByIdempotencyKey(idempotencyKey: string): Promise<StoredOrder | null>;

  /**
   * Reserves stock for every item and writes the order and its `order.placed` outbox event in a single
   * transaction: all or nothing. If any
   * item lacks stock, throws `OutOfStockError` and nothing is reserved or written. If another request
   * already committed an order with the same key, returns it as a replay (same body) or throws
   * `IdempotencyKeyReusedError` (different body); this request's reservation is rolled back either way.
   */
  placeOrder(order: NewOrder): Promise<PlaceOrderResult>;
}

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
