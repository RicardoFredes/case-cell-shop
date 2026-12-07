import type { OutboxCleanup } from '@/infra/database/outbox-cleanup.js';
import type { WorkerDefinition } from './background-worker.js';

type OutboxCleanupWorkerDeps = {
  cleanup: Pick<OutboxCleanup, 'runOnce'>;
  intervalMs: number;
};

/** Deletes, every interval, the outbox events published longer ago than the retention. */
export function outboxCleanupWorker({ cleanup, intervalMs }: OutboxCleanupWorkerDeps): WorkerDefinition {
  return {
    name: 'outbox-cleanup',
    trigger: { type: 'interval', intervalMs, run: () => cleanup.runOnce() },
  };
}
