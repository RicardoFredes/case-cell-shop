import type { Database } from '@/infra/database/client.js';
import { CATALOG_SEED } from '@/infra/erp/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { buildStockSeed, seedStock } from '@/modules/inventory/index.js';

/**
 * Demo stock for the fake ERP catalog. Lives in the composition root because it joins two modules (ERP
 * catalog and inventory); shared by the API boot (PGlite) and the `make seed` script (PostgreSQL).
 */
export async function seedDemoStock(database: Pick<Database, 'db'>, logger: Logger): Promise<void> {
  const inserted = await seedStock(database, buildStockSeed(CATALOG_SEED));
  logger.info({ event: 'db.seeded', table: 'product_stock', inserted }, 'estoque de demonstração aplicado');
}
