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

const DEFAULT_AVAILABLE = 50;

/** Stock of the ERP seed's scenario products, by id; `null` means no stock row at all. */
const SCENARIO_STOCK: Readonly<Record<string, number | null>> = {
  produto_sem_estoque: 0,
  produto_uma_unidade: 1,
  produto_estoque_baixo: 3,
  produto_estoque_alto: 1000,
  produto_sem_linha_estoque: null,
};

/** Demo stock: the scenario products get their own quantity and every other product gets 50. */
export function buildStockSeed(products: readonly { id: string }[]): StockSeedEntry[] {
  return products.flatMap((product) => {
    const available = SCENARIO_STOCK[product.id];
    if (available === null) return [];
    return [{ productId: product.id, available: available ?? DEFAULT_AVAILABLE }];
  });
}
