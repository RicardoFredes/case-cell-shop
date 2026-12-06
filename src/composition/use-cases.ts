import type { Cache, CacheStrategy } from '@/infra/cache/index.js';
import type { AppDatabase } from '@/infra/database/client.js';
import type { ErpService } from '@/infra/erp/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { DrizzleStockRepository } from '@/modules/inventory/index.js';
import {
  DrizzleOrderRepository,
  GetOrderStatusUseCase,
  HandleOrderPlacedUseCase,
  PlaceOrderUseCase,
} from '@/modules/orders/index.js';
import { ListProductsUseCase } from '@/modules/products/index.js';

export type UseCasesDeps = {
  logger: Logger;
  db: AppDatabase;
  /** Source of truth for catalog and price; every module that talks to the ERP shares this instance. */
  erp: ErpService;
  /** Storefront deadline for reading the ERP catalog. The default lives only in `config.ts`. */
  erpCatalogTimeoutMs: number;
  /** Checkout deadline for confirming prices in the ERP. The default lives only in `config.ts`. */
  erpPricingTimeoutMs: number;
  /** One instance per process (or a shared Redis): requests only see each other's entries through it. */
  catalogCache: Cache;
  /** Fresh, stale-while-revalidate and stale-if-error times for the ERP catalog. */
  catalogCacheStrategy: CacheStrategy;
};

/**
 * Builds the object graph once per process, so every entry point (HTTP, worker) shares the same
 * repositories and use cases.
 */
export function createUseCases(deps: UseCasesDeps) {
  const { logger, db, erp } = deps;

  // Storefront: products reads availability through the StockReader port, implemented by inventory.
  const listProducts = new ListProductsUseCase({
    erp,
    stock: new DrizzleStockRepository(db),
    logger,
    erpTimeoutMs: deps.erpCatalogTimeoutMs,
    cache: deps.catalogCache,
    cacheStrategy: deps.catalogCacheStrategy,
  });

  // Checkout: price confirmed in the ERP; stock reservation and order in a single orders-module transaction.
  const orders = new DrizzleOrderRepository(db);
  const placeOrder = new PlaceOrderUseCase({ erp, orders, logger, erpTimeoutMs: deps.erpPricingTimeoutMs });
  const getOrderStatus = new GetOrderStatusUseCase({ orders });
  // Worker: consumes order.placed from the queue.
  const handleOrderPlaced = new HandleOrderPlacedUseCase({ orders, logger });

  return { listProducts, placeOrder, getOrderStatus, handleOrderPlaced };
}

export type UseCases = ReturnType<typeof createUseCases>;
