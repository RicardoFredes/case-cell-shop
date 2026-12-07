import type { Logger } from '@/infra/telemetry/logger.js';
import type { SyncProductsUseCase } from '@/modules/inventory/index.js';
import { BackgroundWorker } from './background-worker.js';

type ProductSyncWorkerDeps = {
  syncProducts: Pick<SyncProductsUseCase, 'runOnce'>;
  intervalMs: number;
  logger: Logger;
};

/**
 * Copies, every interval, the stock and price the ERP changed into the store's mirror. The first cycle runs
 * at once: checkout only sells after a sync succeeded.
 */
export function createProductSyncWorker({ syncProducts, intervalMs, logger }: ProductSyncWorkerDeps) {
  return new BackgroundWorker({
    name: 'product-sync',
    logger,
    trigger: { type: 'interval', intervalMs, run: () => syncProducts.runOnce() },
  });
}
