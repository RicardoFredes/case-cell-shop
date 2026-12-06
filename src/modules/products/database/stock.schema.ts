import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Disponibilidade vendável da loja, por produto do ERP. É a única fonte de estoque: a vitrine mostra e o
 * checkout decide pela reserva atômica. O `check` é a rede de segurança contra estoque negativo.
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
