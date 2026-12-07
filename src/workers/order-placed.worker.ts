import type { Queue } from '@/infra/queue/index.js';
import type { HandleOrderPlacedUseCase } from '@/modules/orders/index.js';
import type { WorkerDefinition } from './background-worker.js';

type OrderPlacedWorkerDeps = {
  queue: Pick<Queue, 'consume'>;
  handleOrderPlaced: Pick<HandleOrderPlacedUseCase, 'execute'>;
};

/** Consumes `order.placed` from the queue and invoices the order in the ERP. */
export function orderPlacedWorker({ queue, handleOrderPlaced }: OrderPlacedWorkerDeps): WorkerDefinition {
  return {
    name: 'order-placed',
    trigger: { type: 'queue', queue, handle: (message) => handleOrderPlaced.execute(message) },
  };
}
