import type { Meter } from '@opentelemetry/api';
import type { Logger } from '@/infra/telemetry/logger.js';
import { withTimeout } from '@/shared/async/with-timeout.js';

type GaugeSpec = { name: string; description: string; unit?: string };

type QueryGaugesOptions<TKey extends string> = {
  meter: Meter;
  logger: Logger;
  /** Names the read in logs (e.g. `outbox`). */
  source: string;
  gauges: Record<TKey, GaugeSpec>;
  /** Runs on every scrape; a `null` value leaves that series out. */
  read: () => Promise<Record<TKey, number | null>>;
  timeoutMs: number;
};

/**
 * Gauges whose values come from one read per scrape (e.g. a database query). A slow or failing read never
 * fails the scrape: past `timeoutMs` or on error, its series are left out and the failure is logged.
 */
export function registerQueryGauges<TKey extends string>({
  meter,
  logger,
  source,
  gauges,
  read,
  timeoutMs,
}: QueryGaugesOptions<TKey>): void {
  const entries = (Object.entries(gauges) as [TKey, GaugeSpec][]).map(
    ([key, { name, ...options }]) => [key, meter.createObservableGauge(name, options)] as const,
  );
  meter.addBatchObservableCallback(
    async (result) => {
      let values: Record<TKey, number | null>;
      try {
        values = await withTimeout(read, { ms: timeoutMs, operation: `gauge.${source}` });
      } catch (err) {
        logger.warn(
          { event: 'telemetry.gauge_failed', source, err },
          'falha ao ler uma métrica; série fora deste scrape',
        );
        return;
      }
      for (const [key, gauge] of entries) {
        const value = values[key];
        if (value !== null) result.observe(gauge, value);
      }
    },
    entries.map(([, gauge]) => gauge),
  );
}
