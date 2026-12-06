import type { Database } from '../../../infra/database/client.js';
import { productStock } from './stock.schema.js';

export type StockSeedEntry = { productId: string; available: number };

/**
 * Never overwrites existing rows: running it again neither duplicates rows nor restocks what was sold.
 * Returns how many rows were inserted.
 */
export async function seedStock(database: Pick<Database, 'db'>, entries: StockSeedEntry[]): Promise<number> {
  if (entries.length === 0) return 0;
  const inserted = await database.db
    .insert(productStock)
    .values(entries)
    .onConflictDoNothing({ target: productStock.productId })
    .returning({ productId: productStock.productId });
  return inserted.length;
}

/**
 * Deterministic so the demo covers every case: most at 50, some sold out (0), some low (1 to 3) and the
 * last product with no stock row at all.
 */
export function buildStockSeed(products: readonly { id: string }[]): StockSeedEntry[] {
  return products.slice(0, -1).map((product, index) => {
    if (index % 10 === 3) return { productId: product.id, available: 0 };
    if (index % 10 === 7) return { productId: product.id, available: 1 + (index % 3) };
    return { productId: product.id, available: 50 };
  });
}
