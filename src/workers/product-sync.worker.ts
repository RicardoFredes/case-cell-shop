import type { SyncProductsUseCase } from '@/modules/inventory/index.js';
import type { WorkerDefinition } from './background-worker.js';

type ProductSyncWorkerDeps = {
  syncProducts: Pick<SyncProductsUseCase, 'runOnce'>;
  intervalMs: number;
};

/**
 * Copies, every interval, the stock and price the ERP changed into the store's mirror. The first cycle runs
 * at once: checkout only sells after a sync succeeded.
 */
export function productSyncWorker({ syncProducts, intervalMs }: ProductSyncWorkerDeps): WorkerDefinition {
  return {
    name: 'product-sync',
    trigger: { type: 'interval', intervalMs, run: () => syncProducts.runOnce() },
  };
}
