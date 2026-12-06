import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Sellable availability per ERP product. The single source of stock: the storefront displays it and
 * checkout decides through the atomic reservation. The `check` is the safety net against negative stock.
 */
export const productStock = pgTable(
  'product_stock',
  {
    productId: text('product_id').primaryKey(),
    available: integer('available').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('product_stock_available_non_negative', sql`${table.available} >= 0`)],
);
