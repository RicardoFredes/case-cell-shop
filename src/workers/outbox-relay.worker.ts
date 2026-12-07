import type { OutboxRelay } from '@/infra/database/outbox-relay.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { BackgroundWorker } from './background-worker.js';

type OutboxRelayWorkerDeps = { relay: Pick<OutboxRelay, 'start' | 'stop'>; logger: Logger };

/** Moves the events the checkout wrote in the outbox to the queue, by polling. */
export function createOutboxRelayWorker({ relay, logger }: OutboxRelayWorkerDeps) {
  return new BackgroundWorker({
    name: 'outbox-relay',
    logger,
    trigger: { type: 'loop', start: () => relay.start(), stop: () => relay.stop() },
  });
}
