import type { Logger } from '@/infra/telemetry/logger.js';
import type { SyncProductsUseCase } from '@/modules/inventory/index.js';
import { PeriodicTask } from '@/shared/async/periodic-task.js';

type ProductSyncWorkerDeps = {
  syncProducts: Pick<SyncProductsUseCase, 'runOnce'>;
  intervalMs: number;
  logger: Logger;
};

/**
 * Copies, every interval, the stock and price the ERP changed into the store's mirror. The first cycle runs
 * at once: checkout only sells after a sync succeeded.
 */
export function startProductSyncWorker({
  syncProducts,
  intervalMs,
  logger,
}: ProductSyncWorkerDeps): Pick<PeriodicTask, 'stop'> {
  const task = new PeriodicTask({
    name: 'product-sync',
    intervalMs,
    run: () => syncProducts.runOnce(),
    logger,
  });
  task.start();
  return task;
}
