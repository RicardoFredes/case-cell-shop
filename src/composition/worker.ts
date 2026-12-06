import type { Infra } from '@/composition/infra.js';
import type { UseCases } from '@/composition/use-cases.js';
import type { Config } from '@/config.js';
import { OutboxRelay } from '@/infra/database/outbox-relay.js';
import type { Logger } from '@/infra/telemetry/logger.js';

type WorkerDeps = {
  infra: Pick<Infra, 'database' | 'queue'>;
  useCases: Pick<UseCases, 'handleOrderPlaced'>;
  config: Pick<Config, 'OUTBOX_POLL_INTERVAL_MS' | 'OUTBOX_BATCH_SIZE' | 'OUTBOX_PUBLISH_TIMEOUT_MS'>;
  logger: Logger;
};

/** Asynchronous side of the service: the relay moves outbox events to the queue and the consumer handles them. */
export function startWorker({ infra, useCases, config, logger }: WorkerDeps): { stop(): Promise<void> } {
  infra.queue.consume((message) => useCases.handleOrderPlaced.execute(message));

  const relay = new OutboxRelay({
    db: infra.database.db,
    queue: infra.queue,
    logger,
    batchSize: config.OUTBOX_BATCH_SIZE,
    pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
    publishTimeoutMs: config.OUTBOX_PUBLISH_TIMEOUT_MS,
  });
  relay.start();
  logger.info({ event: 'worker.started' }, 'worker iniciado: relay do outbox e consumidor da fila');

  return { stop: () => relay.stop() };
}
