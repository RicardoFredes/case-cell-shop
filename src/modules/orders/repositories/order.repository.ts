import { and, eq, gte, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../../infra/database/client.js';
import { productStock } from '../../inventory/index.js';
import { orderItems, orders } from '../database/orders.schema.js';
import { IdempotencyKeyReusedError, type OrderItemRef, OutOfStockError } from '../errors.js';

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
};

export type PlacedOrder = {
  orderId: string;
  status: OrderStatus;
  totalCents: number;
  currency: Currency;
  createdAt: string;
};

export type StoredOrder = PlacedOrder & { requestHash: string };

/** `replayed`: the key already had an order with the same body, which is returned instead of a new one. */
export type PlaceOrderResult = { order: PlacedOrder; replayed: boolean };

export interface OrderRepository {
  findById(orderId: string): Promise<PlacedOrder | null>;

  findByIdempotencyKey(idempotencyKey: string): Promise<StoredOrder | null>;

  /**
   * Reserves stock for every item and writes the order in a single transaction: all or nothing. If any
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
    const [row] = await this.db
      .select({
        orderId: orders.id,
        status: orders.status,
        totalCents: orders.totalCents,
        currency: orders.currency,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(eq(orders.id, orderId));
    if (!row) return null;
    return { ...row, createdAt: row.createdAt.toISOString() };
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<StoredOrder | null> {
    const [row] = await this.db
      .select({
        orderId: orders.id,
        status: orders.status,
        totalCents: orders.totalCents,
        currency: orders.currency,
        createdAt: orders.createdAt,
        requestHash: orders.requestHash,
      })
      .from(orders)
      .where(eq(orders.idempotencyKey, idempotencyKey));
    if (!row) return null;
    return { ...row, createdAt: row.createdAt.toISOString() };
  }

  async placeOrder(order: NewOrder): Promise<PlaceOrderResult> {
    try {
      return { order: await this.reserveAndInsert(order), replayed: false };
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

  private async reserveAndInsert(order: NewOrder): Promise<PlacedOrder> {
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

/** Postgres `unique_violation`; drizzle may wrap the driver error, so the cause chain is walked. */
function isUniqueViolation(err: unknown): boolean {
  for (
    let current: unknown = err;
    current instanceof Object;
    current = (current as { cause?: unknown }).cause
  ) {
    if ((current as { code?: unknown }).code === '23505') return true;
  }
  return false;
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
