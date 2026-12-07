import type { MessageHandler, Queue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { PeriodicTask } from '@/shared/async/periodic-task.js';

/** What wakes the worker up. */
export type WorkerTrigger =
  /** Runs `run`, waits `intervalMs` and repeats; the first cycle runs at once. */
  | { type: 'interval'; intervalMs: number; run: () => Promise<unknown> }
  /** Hands every message of the queue to `handle`. Retry, backoff and DLQ belong to the queue. */
  | { type: 'queue'; queue: Pick<Queue, 'consume'>; handle: MessageHandler }
  /** A loop that already paces itself (e.g. the outbox relay, which polls again at once after a full batch). */
  | { type: 'loop'; start: () => void; stop: () => Promise<void> };

/**
 * What a file of `src/workers/` declares: which worker it is, what wakes it up and which use case it calls.
 * Declarative on purpose: the composition root is the only place that turns it into a running worker.
 */
export type WorkerDefinition = {
  /** Unique among the workers; every log line of the worker carries it as `worker`. */
  name: string;
  trigger: WorkerTrigger;
};

type BackgroundWorkerOptions = WorkerDefinition & {
  logger: Logger;
  /** Clock for the cycle duration. */
  now?: () => number;
  /** Wait between cycles of an `interval` trigger; must reject when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

/**
 * Runs a `WorkerDefinition`. It owns the operational logs, so every worker reports the same way:
 *
 * - `worker.started` / `worker.stopped` (`info`);
 * - `worker.cycle_completed` (`debug`) with `durationMs`, for `interval` triggers;
 * - `worker.cycle_overrun` (`warn`) when a cycle took longer than its interval: cycles never overlap, so the
 *   worker is falling behind;
 * - `worker.cycle_failed` (`error`) when a cycle threw; the next one still runs.
 *
 * A failed message of a `queue` trigger is not logged here: the queue reports the retry or the DLQ.
 * No rule lives in a worker: what a cycle decided is logged by the use case.
 */
export class BackgroundWorker {
  readonly name: string;
  private readonly logger: Logger;
  private readonly trigger: WorkerTrigger;
  private readonly now: () => number;
  private readonly task: PeriodicTask | undefined;
  private started = false;

  constructor({ name, logger, trigger, now = () => performance.now(), sleep }: BackgroundWorkerOptions) {
    this.name = name;
    this.logger = logger;
    this.trigger = trigger;
    this.now = now;
    if (trigger.type === 'interval') {
      const { intervalMs, run } = trigger;
      this.task = new PeriodicTask({
        name,
        intervalMs,
        run: () => this.runCycle(run, intervalMs),
        logger,
        sleep,
      });
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const { trigger } = this;
    if (trigger.type === 'queue') trigger.queue.consume(trigger.handle);
    else if (trigger.type === 'loop') trigger.start();
    else this.task?.start();
    this.logger.info(
      { event: 'worker.started', worker: this.name, trigger: trigger.type },
      'worker iniciado',
    );
  }

  /** Resolves once the work in progress finished, so the shutdown never cuts a cycle in half. */
  async stop(): Promise<void> {
    if (!this.started) return;
    // A `queue` trigger has nothing to wait for here: closing the queue drains its consumer.
    if (this.trigger.type === 'loop') await this.trigger.stop();
    else await this.task?.stop();
    this.logger.info({ event: 'worker.stopped', worker: this.name }, 'worker parado');
  }

  /** Never throws: a failed cycle is this worker's to report, and the loop goes on. */
  private async runCycle(run: () => Promise<unknown>, intervalMs: number): Promise<void> {
    const startedAt = this.now();
    try {
      await run();
    } catch (err) {
      this.logger.error(
        { event: 'worker.cycle_failed', worker: this.name, durationMs: this.elapsedSince(startedAt), err },
        'falha num ciclo do worker; tenta de novo no próximo',
      );
      return;
    }
    const durationMs = this.elapsedSince(startedAt);
    if (durationMs > intervalMs) {
      this.logger.warn(
        { event: 'worker.cycle_overrun', worker: this.name, durationMs, intervalMs },
        'ciclo do worker demorou mais que o intervalo',
      );
      return;
    }
    this.logger.debug(
      { event: 'worker.cycle_completed', worker: this.name, durationMs },
      'ciclo do worker concluído',
    );
  }

  private elapsedSince(startedAt: number): number {
    return Math.round(this.now() - startedAt);
  }
}
