// The schema is public because checkout reserves stock in the same transaction as the order
// (a documented exception to the module boundary).
export { productStock, productSyncState, sellableStock } from './database/stock.schema.js';
export { buildStockSeed, type StockSeedEntry, seedStock } from './database/stock.seed.js';
export {
  type InventoryDevtoolsRoutesDeps,
  registerInventoryDevtoolsRoutes,
} from './http/inventory.routes.js';
export { DrizzleStockRepository } from './repositories/drizzle-stock.repository.js';
export type {
  AppliedErpProducts,
  MirroredPrices,
  ProductMirror,
  ProductPriceReader,
  StockReader,
} from './repositories/stock.repository.js';
export { type ProductSyncSummary, SyncProductsUseCase } from './use-cases/sync-products.use-case.js';
