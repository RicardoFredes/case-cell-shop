import type { Database } from '@/infra/database/client.js';
import type { ErpProduct } from '@/infra/erp/index.js';
import { productStock } from './stock.schema.js';

export type StockSeedEntry = {
  productId: string;
  onHand: number;
  unitPriceCents?: number;
  /** The ERP `updatedAt` this entry was copied from (ISO 8601). */
  erpUpdatedAt?: string;
};

/**
 * Never overwrites existing rows: running it again neither duplicates rows nor restocks what was sold.
 * Returns how many rows were inserted.
 */
export async function seedStock(database: Pick<Database, 'db'>, entries: StockSeedEntry[]): Promise<number> {
  if (entries.length === 0) return 0;
  const inserted = await database.db
    .insert(productStock)
    .values(
      entries.map(({ productId, onHand, unitPriceCents, erpUpdatedAt }) => ({
        productId,
        onHand,
        unitPriceCents,
        erpUpdatedAt: erpUpdatedAt ? new Date(erpUpdatedAt) : undefined,
      })),
    )
    .onConflictDoNothing({ target: productStock.productId })
    .returning({ productId: productStock.productId });
  return inserted.length;
}

/** Scenario product left without a row, so the first sync is what creates it. */
const NO_ROW_SCENARIO = 'produto_sem_linha_estoque';

/** Demo mirror: a copy of the ERP catalog as it is when the store first boots. */
export function buildStockSeed(
  products: readonly Pick<ErpProduct, 'id' | 'stockOnHand' | 'priceCents' | 'updatedAt'>[],
): StockSeedEntry[] {
  return products
    .filter((product) => product.id !== NO_ROW_SCENARIO)
    .map((product) => ({
      productId: product.id,
      onHand: product.stockOnHand,
      unitPriceCents: product.priceCents,
      erpUpdatedAt: product.updatedAt,
    }));
}
