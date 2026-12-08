import type { Infra } from '@/composition/infra.js';
import type { UseCases } from '@/composition/use-cases.js';
import type { Config } from '@/config.js';
import { OutboxCleanup } from '@/infra/database/outbox-cleanup.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import {
  BackgroundWorker,
  orderEventsWorker,
  outboxCleanupWorker,
  outboxRelayWorker,
  paymentSettlementWorker,
  productSyncWorker,
  reconciliationWorker,
} from '@/workers/index.js';

type WorkerDeps = {
  infra: Pick<Infra, 'database' | 'queue' | 'telemetry'>;
  useCases: Pick<
    UseCases,
    'authorizePayment' | 'handleOrderPaid' | 'settlePayments' | 'reconcileOrders' | 'syncProducts'
  >;
  config: Pick<
    Config,
    | 'OUTBOX_POLL_INTERVAL_MS'
    | 'OUTBOX_BATCH_SIZE'
    | 'OUTBOX_PUBLISH_TIMEOUT_MS'
    | 'OUTBOX_CLEANUP_INTERVAL_MS'
    | 'OUTBOX_RETENTION_DAYS'
    | 'OUTBOX_CLEANUP_BATCH_SIZE'
    | 'RECONCILIATION_INTERVAL_MS'
    | 'PAYMENT_SETTLEMENT_INTERVAL_MS'
    | 'PRODUCT_SYNC_INTERVAL_MS'
  >;
  logger: Logger;
};

/**
 * Asynchronous side of the service. The list below is the registry: a worker runs only if it is here. Each
 * file of `src/workers/` only declares its worker; this is the single place that builds them, so what every
 * worker shares (the logger) is passed once.
 */
export function startWorker({ infra, useCases, config, logger }: WorkerDeps): { stop(): Promise<void> } {
  const workers = [
    orderEventsWorker({
      queue: infra.queue,
      authorizePayment: useCases.authorizePayment,
      handleOrderPaid: useCases.handleOrderPaid,
      logger,
    }),
    outboxRelayWorker({
      relay: new OutboxRelay({
        db: infra.database.db,
        queue: infra.queue,
        logger,
        batchSize: config.OUTBOX_BATCH_SIZE,
        pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
        publishTimeoutMs: config.OUTBOX_PUBLISH_TIMEOUT_MS,
        tracer: infra.telemetry.tracer,
      }),
    }),
    outboxCleanupWorker({
      cleanup: new OutboxCleanup({
        db: infra.database.db,
        logger,
        retentionDays: config.OUTBOX_RETENTION_DAYS,
        batchSize: config.OUTBOX_CLEANUP_BATCH_SIZE,
      }),
      intervalMs: config.OUTBOX_CLEANUP_INTERVAL_MS,
    }),
    reconciliationWorker({
      reconcileOrders: useCases.reconcileOrders,
      intervalMs: config.RECONCILIATION_INTERVAL_MS,
    }),
    paymentSettlementWorker({
      settlePayments: useCases.settlePayments,
      intervalMs: config.PAYMENT_SETTLEMENT_INTERVAL_MS,
    }),
    productSyncWorker({
      syncProducts: useCases.syncProducts,
      intervalMs: config.PRODUCT_SYNC_INTERVAL_MS,
    }),
  ].map((definition) => new BackgroundWorker({ ...definition, logger }));

  for (const worker of workers) worker.start();

  return {
    stop: async () => {
      await Promise.all(workers.map((worker) => worker.stop()));
    },
  };
}
