import type { Infra } from '@/composition/infra.js';
import type { UseCases } from '@/composition/use-cases.js';
import type { Config } from '@/config.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import {
  startOrderPlacedWorker,
  startOutboxRelayWorker,
  startProductSyncWorker,
  startReconciliationWorker,
} from '@/workers/index.js';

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
 * Asynchronous side of the service: starts every worker of `src/workers/` and stops them together. Each
 * worker file is only the trigger (queue or timer) that calls a use case.
 */
export function startWorker({ infra, useCases, config, logger }: WorkerDeps): { stop(): Promise<void> } {
  startOrderPlacedWorker({ queue: infra.queue, handleOrderPlaced: useCases.handleOrderPlaced });

  const relay = startOutboxRelayWorker({
    relay: new OutboxRelay({
      db: infra.database.db,
      queue: infra.queue,
      logger,
      batchSize: config.OUTBOX_BATCH_SIZE,
      pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
      publishTimeoutMs: config.OUTBOX_PUBLISH_TIMEOUT_MS,
      tracer: infra.telemetry.tracer,
    }),
  });
  const reconciliation = startReconciliationWorker({
    reconcileOrders: useCases.reconcileOrders,
    intervalMs: config.RECONCILIATION_INTERVAL_MS,
    logger,
  });
  const productSync = startProductSyncWorker({
    syncProducts: useCases.syncProducts,
    intervalMs: config.PRODUCT_SYNC_INTERVAL_MS,
    logger,
  });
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
