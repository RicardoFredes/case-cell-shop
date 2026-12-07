import type { OutboxRelay } from '@/infra/database/outbox-relay.js';

type OutboxRelayWorkerDeps = { relay: OutboxRelay };

/** Moves the events the checkout wrote in the outbox to the queue, by polling. */
export function startOutboxRelayWorker({ relay }: OutboxRelayWorkerDeps): Pick<OutboxRelay, 'stop'> {
  relay.start();
  return relay;
}
