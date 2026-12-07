import type { Queue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { HandleOrderPlacedUseCase } from '@/modules/orders/index.js';
import { BackgroundWorker } from './background-worker.js';

type OrderPlacedWorkerDeps = {
  queue: Pick<Queue, 'consume'>;
  handleOrderPlaced: Pick<HandleOrderPlacedUseCase, 'execute'>;
  logger: Logger;
};

/** Consumes `order.placed` from the queue and invoices the order in the ERP. */
export function createOrderPlacedWorker({ queue, handleOrderPlaced, logger }: OrderPlacedWorkerDeps) {
  return new BackgroundWorker({
    name: 'order-placed',
    logger,
    trigger: { type: 'queue', queue, handle: (message) => handleOrderPlaced.execute(message) },
  });
}
