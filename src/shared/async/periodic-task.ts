import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from '@/infra/telemetry/logger.js';

type PeriodicTaskOptions = {
  /** Shows in the failure log, to tell the tasks apart. */
  name: string;
  intervalMs: number;
  run: () => Promise<unknown>;
  logger: Logger;
  /** Must reject when the signal aborts and clear its timer. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

/**
 * Runs `run`, waits `intervalMs` and repeats until `stop`. Cycles never overlap, and a failed cycle is
 * logged without ending the loop: the next one tries again.
 */
export class PeriodicTask {
  private readonly options: PeriodicTaskOptions;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly stopping = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(options: PeriodicTaskOptions) {
    this.options = options;
    this.sleep = options.sleep ?? defaultSleep;
  }

  start(): void {
    if (this.loop) return;
    this.loop = (async () => {
      while (!this.stopping.signal.aborted) {
        await this.runCycle();
        await this.sleep(this.options.intervalMs, this.stopping.signal).catch(() => {});
      }
    })();
  }

  /** Waits for the cycle in progress, so the shutdown never cuts one in half. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  private async runCycle(): Promise<void> {
    try {
      await this.options.run();
    } catch (err) {
      this.options.logger.error(
        { event: 'periodic_task.failed', task: this.options.name, err },
        'falha num ciclo de tarefa periódica; tenta de novo no próximo',
      );
    }
  }
}

async function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}
