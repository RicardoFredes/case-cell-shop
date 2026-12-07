import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { createLogger } from '@/infra/telemetry/logger.js';
import { createTelemetry } from '@/infra/telemetry/telemetry.js';

type Labels = Record<string, string>;

const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? (\S+)$/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

type Sample = { name: string; labels: Labels; value: number };

/** Parses the Prometheus exposition format into samples; comments and blank lines are skipped. */
export function parseMetrics(text: string): Sample[] {
  return text.split('\n').flatMap((line) => {
    const match = SAMPLE_LINE.exec(line);
    if (!match) return [];
    const [, name = '', rawLabels = '', value = ''] = match;
    const labels = Object.fromEntries([...rawLabels.matchAll(LABEL)].map(([, key = '', v = '']) => [key, v]));
    return [{ name, labels, value: Number(value) }];
  });
}

/** Samples of `name` whose labels include every one in `labels`. */
export function samplesOf(text: string, name: string, labels: Labels = {}): Sample[] {
  return parseMetrics(text).filter(
    (sample) =>
      sample.name === name && Object.entries(labels).every(([key, value]) => sample.labels[key] === value),
  );
}

/** Sum of the matching samples, or `undefined` when no series matches (e.g. a gauge left out of a scrape). */
export function metricValue(text: string, name: string, labels: Labels = {}): number | undefined {
  const samples = samplesOf(text, name, labels);
  return samples.length === 0 ? undefined : samples.reduce((sum, sample) => sum + sample.value, 0);
}

/**
 * Real telemetry with its own meter provider (no series shared between tests) and spans kept in memory.
 * `metric` reads the current value the way a Prometheus scrape would.
 */
export function createTestTelemetry() {
  const spans = new InMemorySpanExporter();
  const telemetry = createTelemetry({
    serviceName: 'test',
    logger: createLogger({ level: 'silent', service: 'test' }),
    spanExporter: spans,
  });
  return {
    telemetry,
    spans,
    metric: async (name: string, labels?: Labels) =>
      metricValue(await telemetry.collectMetrics(), name, labels),
  };
}
