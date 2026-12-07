import type { Queue } from '@/infra/queue/index.js';
import type { HandleOrderPlacedUseCase } from '@/modules/orders/index.js';

type OrderPlacedWorkerDeps = {
  queue: Pick<Queue, 'consume'>;
  handleOrderPlaced: Pick<HandleOrderPlacedUseCase, 'execute'>;
};

/**
 * Consumes `order.placed` from the queue and invoices the order in the ERP. Retry, backoff and DLQ belong to
 * the queue; closing the queue is what stops this worker.
 */
export function startOrderPlacedWorker({ queue, handleOrderPlaced }: OrderPlacedWorkerDeps): void {
  queue.consume((message) => handleOrderPlaced.execute(message));
}
