import type { Infra } from '@/composition/infra.js';
import type { UseCases } from '@/composition/use-cases.js';
import type { Config } from '@/config.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { PeriodicTask } from '@/shared/async/periodic-task.js';

type WorkerDeps = {
  infra: Pick<Infra, 'database' | 'queue' | 'telemetry'>;
  useCases: Pick<UseCases, 'handleOrderPlaced' | 'reconcileOrders' | 'syncProducts'>;
  config: Pick<
    Config,
    | 'OUTBOX_POLL_INTERVAL_MS'
    | 'OUTBOX_BATCH_SIZE'
    | 'OUTBOX_PUBLISH_TIMEOUT_MS'
    | 'RECONCILIATION_INTERVAL_MS'
    | 'PRODUCT_SYNC_INTERVAL_MS'
  >;
  logger: Logger;
};

/**
 * Asynchronous side of the service: the relay moves outbox events to the queue, the consumer handles them,
 * the reconciliation settles orders whose invoice outcome is unknown, and the product sync keeps the
 * store's mirror of the ERP stock and price current.
 */
export function startWorker({ infra, useCases, config, logger }: WorkerDeps): { stop(): Promise<void> } {
  infra.queue.consume((message) => useCases.handleOrderPlaced.execute(message));

  const relay = new OutboxRelay({
    db: infra.database.db,
    queue: infra.queue,
    logger,
    batchSize: config.OUTBOX_BATCH_SIZE,
    pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
    publishTimeoutMs: config.OUTBOX_PUBLISH_TIMEOUT_MS,
    tracer: infra.telemetry.tracer,
  });
  relay.start();

  const reconciliation = new PeriodicTask({
    name: 'reconciliation',
    intervalMs: config.RECONCILIATION_INTERVAL_MS,
    run: () => useCases.reconcileOrders.runOnce(),
    logger,
  });
  reconciliation.start();

  // The first cycle runs at once: checkout only sells after a sync succeeded.
  const productSync = new PeriodicTask({
    name: 'product-sync',
    intervalMs: config.PRODUCT_SYNC_INTERVAL_MS,
    run: () => useCases.syncProducts.runOnce(),
    logger,
  });
  productSync.start();
  logger.info(
    { event: 'worker.started' },
    'worker iniciado: relay do outbox, consumer da queue, reconciliação e sync de produtos',
  );

  return {
    stop: async () => {
      await Promise.all([relay.stop(), reconciliation.stop(), productSync.stop()]);
    },
  };
}
