import { sql } from 'drizzle-orm';
import { check, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Currency } from '@/modules/orders/currency.js';
import type { OrderStatus } from '@/modules/orders/order-status.js';
import type { PaymentStatus } from '@/modules/orders/payment-status.js';

/** Born `PENDING` in the same transaction that reserves stock; the ERP invoices it later. */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey(),
    status: text('status').$type<OrderStatus>().notNull(),
    totalCents: integer('total_cents').notNull(),
    currency: text('currency').$type<Currency>().notNull(),
    // Unique: a retried checkout with the same key can never create a second order, even when the retries
    // race; the losing transaction hits this constraint and rolls back its stock reservation.
    idempotencyKey: text('idempotency_key').notNull().unique(),
    /** SHA-256 of the validated body, to tell a retry from a reused key with a different order. */
    requestHash: text('request_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Committed before the ERP call. The ERP does not deduplicate, so only whoever set it may call the ERP;
    // a redelivered event finds it set and does not invoice again.
    invoicingStartedAt: timestamp('invoicing_started_at', { withTimezone: true }),
    /** Already translated from the ERP answer. */
    invoiceId: text('invoice_id'),
    /** Our short reason for `RECONCILING` or `FAILED`, never the ERP's own text. */
    statusReason: text('status_reason'),
    /** Reconciliation cycles already spent on this order; past the limit the job leaves it to operations. */
    reconciliationAttempts: integer('reconciliation_attempts').notNull().default(0),
    // Next time the reconciliation job may take the order. Also its lease: a cycle pushes it forward before
    // calling the ERP, so another replica skips the order meanwhile.
    nextReconciliationAt: timestamp('next_reconciliation_at', { withTimezone: true }),
    /** `null` until the gateway authorizes the payment. */
    paymentStatus: text('payment_status').$type<PaymentStatus>(),
    /** Id the gateway gave the authorization; capture and cancel refer to it. */
    paymentId: text('payment_id'),
  },
  (table) => [check('orders_total_cents_non_negative', sql`${table.totalCents} >= 0`)],
);

/** Price is frozen at checkout time (later ERP changes do not affect it). */
export const orderItems = pgTable(
  'order_items',
  {
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    productId: text('product_id').notNull(),
    quantity: integer('quantity').notNull(),
    unitPriceCents: integer('unit_price_cents').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orderId, table.productId] }),
    check('order_items_quantity_positive', sql`${table.quantity} > 0`),
    check('order_items_unit_price_non_negative', sql`${table.unitPriceCents} >= 0`),
  ],
);
