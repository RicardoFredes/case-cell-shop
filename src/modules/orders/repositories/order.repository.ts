import type { Currency } from '@/modules/orders/currency.js';
import type { OrderPaidEvent } from '@/modules/orders/events/order-paid.event.js';
import type { OrderStatus } from '@/modules/orders/order-status.js';
import type { PaymentStatus } from '@/modules/orders/payment-status.js';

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
  /** W3C trace context of the checkout, stored with the event so the worker continues its trace. */
  traceContext?: Record<string, string>;
};

export type PlacedOrder = {
  orderId: string;
  status: OrderStatus;
  /** `null` until the gateway authorizes the payment. */
  paymentStatus: PaymentStatus | null;
  totalCents: number;
  currency: Currency;
  createdAt: string;
};

export type StoredOrder = PlacedOrder & { requestHash: string };

/** An order whose invoice outcome is unknown, with what the reconciliation needs to invoice it again. */
export type ReconciliationCandidate = {
  orderId: string;
  status: 'PENDING' | 'RECONCILING';
  /** Attempts already spent, before this cycle. */
  attempts: number;
  totalCents: number;
  currency: Currency;
  items: NewOrderItem[];
  /** Opaque: identifies the lease this claim wrote, so the cycle can tell whether it still holds the order. */
  leaseToken: string;
};

export type ReconciliationClaim = {
  /** Minimum age of the last invoicing claim; younger orders may still have an ERP call in flight. */
  settleMs: number;
  /** How long the taken orders stay out of other cycles. */
  leaseMs: number;
  limit: number;
  /** Orders that already spent this many attempts are left to operations. */
  maxAttempts: number;
  /** Takes orders scheduled for later and ignores `settleMs` (devtools only). */
  ignoreSchedule?: boolean;
};

/** An uncertain order that ran out of reconciliation attempts: only an operator moves it now. */
export type StuckOrder = {
  orderId: string;
  status: 'PENDING' | 'RECONCILING';
  statusReason: string | null;
  attempts: number;
  totalCents: number;
  currency: Currency;
  /** ISO 8601; when the last ERP invoicing call started, `null` if none did. */
  invoicingStartedAt: string | null;
  /** ISO 8601. */
  createdAt: string;
};

/** A payment the gateway authorized, with the event that hands the order over to invoicing. */
export type PaymentAuthorizationRecord = {
  paymentId: string;
  event: OrderPaidEvent;
  /** Of the request that placed the order; travels on with the `order.paid` event. */
  correlationId: string;
  traceContext?: Record<string, string>;
};

/** An authorized payment whose order reached a final status: what is left to do at the gateway. */
export type PaymentToSettle = {
  orderId: string;
  paymentId: string;
  /** `capture` for an `INVOICED` order, `cancel` for a `FAILED` one. */
  action: 'capture' | 'cancel';
};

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

  /**
   * Marks a `PENDING` order as being invoiced, committed before the ERP is called. Returns `false` if it was
   * already claimed or is no longer `PENDING`: the caller must not call the ERP.
   */
  claimInvoicing(orderId: string): Promise<boolean>;

  // Transitions below only change a `PENDING` order and return whether they did.

  /**
   * `PENDING → INVOICED`, right after the ERP issued the invoice: in the same transaction, releases the
   * reservation and lowers the stock on hand by the invoiced units, once.
   */
  markInvoiced(orderId: string, invoiceId: string): Promise<boolean>;

  /** `PENDING → RECONCILING`: the outcome is unknown, so the stock stays reserved. */
  markReconciling(orderId: string, reason: string): Promise<boolean>;

  /**
   * `PENDING → FAILED`, releasing the reservation in the same transaction. Concurrent calls release it
   * once: only the call that changed the row does it.
   */
  markFailed(orderId: string, reason: string): Promise<boolean>;

  // Reconciliation: orders `RECONCILING`, or `PENDING` with a claim and no outcome. Transitions below only
  // change such an order and return whether they did.

  /**
   * Takes up to `limit` uncertain orders due for reconciliation and leases them, in one transaction that
   * skips rows another replica holds: concurrent callers never get the same order.
   */
  claimForReconciliation(claim: ReconciliationClaim): Promise<ReconciliationCandidate[]>;

  /**
   * Extends the lease of one claimed order by `leaseMs`, only if the lease is still the one `leaseToken`
   * names. Returns `false` when another cycle claimed the order since (the lease expired mid-cycle): the
   * caller must leave the order to that cycle and not call the ERP.
   */
  renewReconciliationLease(orderId: string, leaseToken: string, leaseMs: number): Promise<boolean>;

  /** Renews the invoicing claim, committed before the ERP is called again. */
  reclaimInvoicing(orderId: string): Promise<boolean>;

  /**
   * Uncertain → `INVOICED`, releasing the reservation in the same transaction, once. The stock on hand is
   * left to the sync. `reason` stays as the status reason (e.g. `manual`), cleared by default.
   */
  resolveInvoiced(orderId: string, invoiceId: string, reason?: string): Promise<boolean>;

  /** Uncertain → `FAILED`, releasing the reservation in the same transaction, once. */
  resolveFailed(orderId: string, reason: string): Promise<boolean>;

  /**
   * Records a spent attempt and when to try again, `delayMs` from the database clock (the same clock the
   * claim compares against); a `PENDING` order becomes `RECONCILING`.
   */
  scheduleReconciliation(
    orderId: string,
    schedule: { attempts: number; delayMs: number; reason: string },
  ): Promise<boolean>;

  /** Uncertain orders with `attempts >= maxAttempts`, oldest first. */
  findStuck(query: {
    maxAttempts: number;
    page: number;
    limit: number;
  }): Promise<{ items: StuckOrder[]; totalItems: number }>;

  /** Gives an uncertain order back to the job: no attempts spent, due at once. */
  restartReconciliation(orderId: string): Promise<boolean>;

  /**
   * Records the authorization and writes the `order.paid` outbox event in a single transaction, only if the
   * order has no payment yet. Returns `false`, writing no event, when another delivery already recorded
   * one. The order status is not checked: an authorization for an order that already left `PENDING` is
   * still recorded, so the settlement can cancel it.
   */
  markPaymentAuthorized(orderId: string, authorization: PaymentAuthorizationRecord): Promise<boolean>;

  /** Authorized payments of orders already `INVOICED` or `FAILED`, oldest order first. */
  findPaymentsToSettle(limit: number): Promise<PaymentToSettle[]>;

  // The two below only change an `AUTHORIZED` payment and return whether they did.

  markPaymentCaptured(orderId: string): Promise<boolean>;

  markPaymentCancelled(orderId: string): Promise<boolean>;
}
