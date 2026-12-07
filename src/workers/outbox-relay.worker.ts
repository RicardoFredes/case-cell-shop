import type { OutboxRelay } from '@/infra/database/outbox-relay.js';
import type { WorkerDefinition } from './background-worker.js';

type OutboxRelayWorkerDeps = { relay: Pick<OutboxRelay, 'start' | 'stop'> };

/** Moves the events the checkout wrote in the outbox to the queue, by polling. */
export function outboxRelayWorker({ relay }: OutboxRelayWorkerDeps): WorkerDefinition {
  return {
    name: 'outbox-relay',
    trigger: { type: 'loop', start: () => relay.start(), stop: () => relay.stop() },
  };
}
