import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * The store's mirror of the ERP, one row per product. `on_hand` and the price come from the ERP and are
 * written by the sync; `reserved` belongs to the store and is written only by checkout and by the order
 * outcomes. Keeping them apart is what lets a sync overwrite the stock without erasing the units held by
 * orders not invoiced yet. What can be sold is `on_hand - reserved`.
 */
export const productStock = pgTable(
  'product_stock',
  {
    productId: text('product_id').primaryKey(),
    onHand: integer('on_hand').notNull(),
    reserved: integer('reserved').notNull().default(0),
    /** `null` only on a row the ERP was never read for. */
    unitPriceCents: integer('unit_price_cents'),
    /** The ERP's `updatedAt` of the version applied to this row. */
    erpUpdatedAt: timestamp('erp_updated_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('product_stock_on_hand_non_negative', sql`${table.onHand} >= 0`),
    check('product_stock_reserved_non_negative', sql`${table.reserved} >= 0`),
  ],
);

/**
 * Units that can still be sold. Negative when the ERP lowered the stock below what is already reserved:
 * readers that show it clamp at zero.
 */
export const sellableStock = sql<number>`${productStock.onHand} - ${productStock.reserved}`;

export const PRODUCT_SYNC_STATE_ID = 'products';

/**
 * A single row: when the last sync cycle ended without an ERP failure. The age of the mirror is kept here
 * and not per product because a cycle only touches the products that changed.
 */
export const productSyncState = pgTable('product_sync_state', {
  id: text('id').primaryKey(),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }).notNull(),
});
