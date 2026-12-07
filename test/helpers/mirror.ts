import type { Database } from '@/infra/database/client.js';
import { CATALOG_SEED } from '@/infra/erp/index.js';
import { DrizzleStockRepository, type StockSeedEntry, seedStock } from '@/modules/inventory/index.js';

/**
 * The mirror as a product sync leaves it, without running one: each product with the given stock, the price
 * of the ERP seed (unless the entry brings its own) and a sync that just succeeded, so checkout sells. Tests
 * about the sync itself run `useCases.syncProducts.runOnce()` instead.
 */
export async function seedMirror(database: Pick<Database, 'db'>, entries: StockSeedEntry[]): Promise<void> {
  await seedStock(
    database,
    entries.map((entry) => ({
      unitPriceCents: CATALOG_SEED.find((product) => product.id === entry.productId)?.priceCents,
      ...entry,
    })),
  );
  await new DrizzleStockRepository(database.db).markSynced();
}
