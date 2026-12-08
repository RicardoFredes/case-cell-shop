import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, type SQL, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import { isUniqueViolation } from '@/infra/database/errors.js';
import { outboxEvents } from '@/infra/database/outbox.schema.js';
import { productStock, sellableStock } from '@/modules/inventory/index.js';
import { orderItems, orders } from '@/modules/orders/database/orders.schema.js';
import { IdempotencyKeyReusedError, type OrderItemRef, OutOfStockError } from '@/modules/orders/errors.js';
import { ORDER_PLACED, type OrderPlacedEvent } from '@/modules/orders/events/order-placed.event.js';
import type { OrderStatus } from '@/modules/orders/order-status.js';
import type { PaymentStatus } from '@/modules/orders/payment-status.js';
import { compareStrings } from '@/shared/collections/compare.js';
import type {
  NewOrder,
  OrderRepository,
  PaymentAuthorizationRecord,
  PaymentToSettle,
  PlacedOrder,
  PlaceOrderResult,
  ReconciliationCandidate,
  ReconciliationClaim,
  StoredOrder,
  StuckOrder,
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
    return this.db.transaction(async (tx) => {
      // The conditional update locks the order row, so concurrent calls settle the stock once.
      const changed = await this.transitionFromPending(tx, orderId, { status: 'INVOICED', invoiceId });
      if (!changed) return false;
      // The ERP has just lowered its stock: lowering `on_hand` here keeps the unit from being sellable
      // again until the next sync.
      await this.settleReservation(tx, orderId, { shipped: true });
      return true;
    });
  }

  async markReconciling(orderId: string, reason: string): Promise<boolean> {
    return this.transitionFromPending(this.db, orderId, { status: 'RECONCILING', statusReason: reason });
  }

  async markFailed(orderId: string, reason: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // The conditional update locks the order row: a concurrent call waits, then sees FAILED and changes
      // nothing, so the reservation is released once.
      const changed = await this.transitionFromPending(tx, orderId, {
        status: 'FAILED',
        statusReason: reason,
      });
      if (!changed) return false;
      await this.settleReservation(tx, orderId, { shipped: false });
      return true;
    });
  }

  async claimForReconciliation({
    settleMs,
    leaseMs,
    limit,
    maxAttempts,
    ignoreSchedule = false,
  }: ReconciliationClaim): Promise<ReconciliationCandidate[]> {
    return this.db.transaction(async (tx) => {
      const conditions: (SQL | undefined)[] = [isUncertain, lt(orders.reconciliationAttempts, maxAttempts)];
      if (!ignoreSchedule) {
        // An order forced to RECONCILING (devtools) has no claim: its age counts from creation.
        conditions.push(
          lte(
            sql`coalesce(${orders.invoicingStartedAt}, ${orders.createdAt})`,
            sql`now() - ${millis(settleMs)}`,
          ),
          or(isNull(orders.nextReconciliationAt), lte(orders.nextReconciliationAt, sql`now()`)),
        );
      }
      // SKIP LOCKED: a concurrent cycle (another replica) skips the rows this one holds; the lease written
      // below keeps them out after the commit, while this cycle calls the ERP.
      const rows = await tx
        .select({
          orderId: orders.id,
          status: orders.status,
          attempts: orders.reconciliationAttempts,
          totalCents: orders.totalCents,
          currency: orders.currency,
        })
        .from(orders)
        .where(and(...conditions))
        .orderBy(asc(orders.createdAt), asc(orders.id))
        .limit(limit)
        .for('update', { skipLocked: true });
      if (rows.length === 0) return [];

      const ids = rows.map((row) => row.orderId);
      const leases = await tx
        .update(orders)
        .set({ nextReconciliationAt: sql`now() + ${millis(leaseMs)}` })
        .where(inArray(orders.id, ids))
        .returning({ orderId: orders.id, token: leaseTokenOf });
      const tokens = new Map(leases.map((lease) => [lease.orderId, lease.token]));
      const items = await tx
        .select({
          orderId: orderItems.orderId,
          productId: orderItems.productId,
          quantity: orderItems.quantity,
          unitPriceCents: orderItems.unitPriceCents,
        })
        .from(orderItems)
        .where(inArray(orderItems.orderId, ids))
        .orderBy(asc(orderItems.productId));

      return rows.map((row) => ({
        orderId: row.orderId,
        status: row.status === 'RECONCILING' ? 'RECONCILING' : 'PENDING',
        attempts: row.attempts,
        totalCents: row.totalCents,
        currency: row.currency,
        items: items
          .filter((item) => item.orderId === row.orderId)
          .map(({ productId, quantity, unitPriceCents }) => ({ productId, quantity, unitPriceCents })),
        leaseToken: tokens.get(row.orderId) ?? '',
      }));
    });
  }

  async renewReconciliationLease(orderId: string, leaseToken: string, leaseMs: number): Promise<boolean> {
    const renewed = await this.db
      .update(orders)
      .set({ nextReconciliationAt: sql`now() + ${millis(leaseMs)}` })
      .where(
        and(
          eq(orders.id, orderId),
          isUncertain,
          eq(orders.nextReconciliationAt, sql`${leaseToken}::timestamptz`),
        ),
      )
      .returning({ id: orders.id });
    return renewed.length > 0;
  }

  async reclaimInvoicing(orderId: string): Promise<boolean> {
    return this.transitionFromUncertain(this.db, orderId, { invoicingStartedAt: sql`now()` });
  }

  async resolveInvoiced(orderId: string, invoiceId: string, reason?: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const changed = await this.transitionFromUncertain(tx, orderId, {
        status: 'INVOICED',
        invoiceId,
        statusReason: reason ?? null,
        nextReconciliationAt: null,
      });
      if (!changed) return false;
      // The invoice may be old enough for the sync to have already mirrored the lowered stock, so
      // `on_hand` is left to the sync: lowering it here could lower it twice, with nothing to undo it.
      await this.settleReservation(tx, orderId, { shipped: false });
      return true;
    });
  }

  async resolveFailed(orderId: string, reason: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // The conditional update locks the order row, so concurrent calls release the reservation once.
      const changed = await this.transitionFromUncertain(tx, orderId, {
        status: 'FAILED',
        statusReason: reason,
        nextReconciliationAt: null,
      });
      if (!changed) return false;
      await this.settleReservation(tx, orderId, { shipped: false });
      return true;
    });
  }

  async scheduleReconciliation(
    orderId: string,
    { attempts, delayMs, reason }: { attempts: number; delayMs: number; reason: string },
  ): Promise<boolean> {
    return this.transitionFromUncertain(this.db, orderId, {
      status: 'RECONCILING',
      reconciliationAttempts: attempts,
      nextReconciliationAt: sql`now() + ${millis(delayMs)}`,
      statusReason: reason,
    });
  }

  async findStuck({
    maxAttempts,
    page,
    limit,
  }: {
    maxAttempts: number;
    page: number;
    limit: number;
  }): Promise<{ items: StuckOrder[]; totalItems: number }> {
    const where = and(isUncertain, gte(orders.reconciliationAttempts, maxAttempts));
    const [rows, [total]] = await Promise.all([
      this.db
        .select({
          orderId: orders.id,
          status: orders.status,
          statusReason: orders.statusReason,
          attempts: orders.reconciliationAttempts,
          totalCents: orders.totalCents,
          currency: orders.currency,
          invoicingStartedAt: orders.invoicingStartedAt,
          createdAt: orders.createdAt,
        })
        .from(orders)
        .where(where)
        .orderBy(asc(orders.createdAt), asc(orders.id))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ count: sql<number>`count(*)::int` }).from(orders).where(where),
    ]);
    return {
      items: rows.map((row) => ({
        ...row,
        status: row.status === 'RECONCILING' ? 'RECONCILING' : 'PENDING',
        invoicingStartedAt: row.invoicingStartedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
      totalItems: total?.count ?? 0,
    };
  }

  async restartReconciliation(orderId: string): Promise<boolean> {
    return this.transitionFromUncertain(this.db, orderId, {
      reconciliationAttempts: 0,
      nextReconciliationAt: null,
    });
  }

  async markPaymentAuthorized(
    orderId: string,
    { paymentId, event, correlationId, traceContext }: PaymentAuthorizationRecord,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // The conditional update locks the order row: a concurrent delivery waits, then sees the payment and
      // changes nothing, so the event is written once.
      const recorded = await tx
        .update(orders)
        .set({ paymentStatus: 'AUTHORIZED', paymentId })
        .where(and(eq(orders.id, orderId), isNull(orders.paymentStatus)))
        .returning({ id: orders.id });
      if (recorded.length === 0) return false;
      // Same transaction as the authorization: an authorized order is never left without the event that
      // gets it invoiced.
      await tx.insert(outboxEvents).values({
        id: event.eventId,
        type: event.type,
        aggregateId: orderId,
        payload: event,
        correlationId,
        traceContext: traceContext ?? null,
      });
      return true;
    });
  }

  async findPaymentsToSettle(limit: number): Promise<PaymentToSettle[]> {
    const rows = await this.db
      .select({ orderId: orders.id, paymentId: orders.paymentId, status: orders.status })
      .from(orders)
      .where(
        and(
          eq(orders.paymentStatus, 'AUTHORIZED'),
          isNotNull(orders.paymentId),
          inArray(orders.status, ['INVOICED', 'FAILED']),
        ),
      )
      .orderBy(asc(orders.createdAt), asc(orders.id))
      .limit(limit);
    return rows.map((row) => ({
      orderId: row.orderId,
      paymentId: row.paymentId ?? '',
      action: row.status === 'INVOICED' ? 'capture' : 'cancel',
    }));
  }

  async markPaymentCaptured(orderId: string): Promise<boolean> {
    return this.settlePayment(orderId, 'CAPTURED');
  }

  async markPaymentCancelled(orderId: string): Promise<boolean> {
    return this.settlePayment(orderId, 'CANCELLED');
  }

  private async settlePayment(
    orderId: string,
    paymentStatus: Exclude<PaymentStatus, 'AUTHORIZED'>,
  ): Promise<boolean> {
    const changed = await this.db
      .update(orders)
      .set({ paymentStatus })
      .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, 'AUTHORIZED')))
      .returning({ id: orders.id });
    return changed.length > 0;
  }

  private async transitionFromUncertain(
    db: Pick<AppDatabase, 'update'>,
    orderId: string,
    changes: OrderChanges,
  ): Promise<boolean> {
    const changed = await db
      .update(orders)
      .set(changes)
      .where(and(eq(orders.id, orderId), isUncertain))
      .returning({ id: orders.id });
    return changed.length > 0;
  }

  /**
   * Ends the reservation of every item of the order. `shipped` also lowers `on_hand`, for units that have
   * just left the ERP stock.
   */
  private async settleReservation(
    tx: Pick<AppDatabase, 'select' | 'update'>,
    orderId: string,
    { shipped }: { shipped: boolean },
  ): Promise<void> {
    // Same lock order as the reservation (by productId), so it cannot deadlock with a checkout.
    const items = await tx
      .select({ productId: orderItems.productId, quantity: orderItems.quantity })
      .from(orderItems)
      .where(eq(orderItems.orderId, orderId))
      .orderBy(asc(orderItems.productId));
    for (const item of items) {
      await tx
        .update(productStock)
        .set({
          reserved: sql`${productStock.reserved} - ${item.quantity}`,
          ...(shipped && { onHand: sql`greatest(${productStock.onHand} - ${item.quantity}, 0)` }),
          updatedAt: sql`now()`,
        })
        .where(eq(productStock.productId, item.productId));
    }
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
          .set({ reserved: sql`${productStock.reserved} + ${item.quantity}`, updatedAt: sql`now()` })
          .where(and(eq(productStock.productId, item.productId), gte(sellableStock, item.quantity)))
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
        traceContext: order.traceContext ?? null,
      });

      return {
        order: {
          orderId: order.orderId,
          status: 'PENDING',
          paymentStatus: null,
          totalCents: order.totalCents,
          currency: order.currency,
          createdAt,
        },
        eventId: event.eventId,
      };
    });
  }
}

/** The invoice outcome is unknown: `RECONCILING`, or `PENDING` claimed for invoicing with no outcome. */
const isUncertain = or(
  eq(orders.status, 'RECONCILING'),
  and(eq(orders.status, 'PENDING'), isNotNull(orders.invoicingStartedAt)),
);

/** The lease as text: full database precision, which a JS `Date` (milliseconds) would lose. */
const leaseTokenOf = sql<string>`${orders.nextReconciliationAt}::text`;

/** Column values for an update; a value may be SQL computed by the database (e.g. `now()`). */
type OrderChanges = { [K in keyof typeof orders.$inferInsert]?: (typeof orders.$inferInsert)[K] | SQL };

/** A duration in milliseconds as a SQL interval, so time arithmetic stays on the database clock. */
const millis = (ms: number) => sql`(${ms}::integer * interval '1 millisecond')`;

const placedOrderColumns = {
  orderId: orders.id,
  status: orders.status,
  paymentStatus: orders.paymentStatus,
  totalCents: orders.totalCents,
  currency: orders.currency,
  createdAt: orders.createdAt,
};

function toPlacedOrder(row: Omit<PlacedOrder, 'createdAt'> & { createdAt: Date }): PlacedOrder {
  return {
    orderId: row.orderId,
    status: row.status,
    paymentStatus: row.paymentStatus,
    totalCents: row.totalCents,
    currency: row.currency,
    createdAt: row.createdAt.toISOString(),
  };
}
