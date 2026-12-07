import type { ReconcileOrdersUseCase } from '@/modules/orders/index.js';
import type { WorkerDefinition } from './background-worker.js';

type ReconciliationWorkerDeps = {
  reconcileOrders: Pick<ReconcileOrdersUseCase, 'runOnce'>;
  intervalMs: number;
};

/** Settles, every interval, the orders whose invoice outcome is unknown. */
export function reconciliationWorker({
  reconcileOrders,
  intervalMs,
}: ReconciliationWorkerDeps): WorkerDefinition {
  return {
    name: 'reconciliation',
    trigger: { type: 'interval', intervalMs, run: () => reconcileOrders.runOnce() },
  };
}
