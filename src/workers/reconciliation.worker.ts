import type { Logger } from '@/infra/telemetry/logger.js';
import type { ReconcileOrdersUseCase } from '@/modules/orders/index.js';
import { BackgroundWorker } from './background-worker.js';

type ReconciliationWorkerDeps = {
  reconcileOrders: Pick<ReconcileOrdersUseCase, 'runOnce'>;
  intervalMs: number;
  logger: Logger;
};

/** Settles, every interval, the orders whose invoice outcome is unknown. */
export function createReconciliationWorker({
  reconcileOrders,
  intervalMs,
  logger,
}: ReconciliationWorkerDeps) {
  return new BackgroundWorker({
    name: 'reconciliation',
    logger,
    trigger: { type: 'interval', intervalMs, run: () => reconcileOrders.runOnce() },
  });
}
