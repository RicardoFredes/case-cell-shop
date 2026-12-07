import type { Logger } from '@/infra/telemetry/logger.js';
import type { ReconcileOrdersUseCase } from '@/modules/orders/index.js';
import { PeriodicTask } from '@/shared/async/periodic-task.js';

type ReconciliationWorkerDeps = {
  reconcileOrders: Pick<ReconcileOrdersUseCase, 'runOnce'>;
  intervalMs: number;
  logger: Logger;
};

/** Settles, every interval, the orders whose invoice outcome is unknown. */
export function startReconciliationWorker({
  reconcileOrders,
  intervalMs,
  logger,
}: ReconciliationWorkerDeps): Pick<PeriodicTask, 'stop'> {
  const task = new PeriodicTask({
    name: 'reconciliation',
    intervalMs,
    run: () => reconcileOrders.runOnce(),
    logger,
  });
  task.start();
  return task;
}
