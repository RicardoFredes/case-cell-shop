import {
  context,
  type Meter,
  type MeterProvider,
  ProxyTracerProvider,
  propagation,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { PrometheusExporter, PrometheusSerializer } from '@opentelemetry/exporter-prometheus';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider as SdkMeterProvider } from '@opentelemetry/sdk-metrics';
import {
  BatchSpanProcessor,
  TracerProvider as SdkTracerProvider,
  SimpleSpanProcessor,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import type { Logger } from './logger.js';

export const TELEMETRY_SCOPE = 'case-cell-shop';

export type Telemetry = {
  serviceName: string;
  /** Injected, never registered as global: each app (and each test) keeps its own series. */
  meterProvider: MeterProvider;
  meter: Meter;
  /** A no-op provider when traces are off: spans cost nothing and nothing leaves the process. */
  tracerProvider: TracerProvider;
  tracer: Tracer;
  /** Current metrics in the Prometheus exposition format. */
  collectMetrics(): Promise<string>;
  /** Flushes pending spans and metrics; call it last, after everything that records them is closed. */
  shutdown(): Promise<void>;
};

type TelemetryOptions = {
  serviceName: string;
  logger: Logger;
  /** Base OTLP/HTTP URL (e.g. `http://jaeger:4318`); without it, traces are off. */
  otlpEndpoint?: string;
  /** Tests only: receives every span synchronously, in place of the OTLP export. */
  spanExporter?: SpanExporter;
};

/**
 * Context and propagation are process-wide by design in OpenTelemetry: the context manager is what carries
 * the active span across `await`. Both are stateless, so registering them once is safe for every app.
 */
function registerContextPropagation(): void {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
}

export function createTelemetry({
  serviceName,
  logger,
  otlpEndpoint,
  spanExporter,
}: TelemetryOptions): Telemetry {
  registerContextPropagation();
  const resource = resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName });

  // Served by the app's own `/metrics` route, never by the exporter's HTTP server.
  const reader = new PrometheusExporter({ preventServerStart: true });
  const meterProvider = new SdkMeterProvider({ resource, readers: [reader] });
  // Positional: prefix, appendTimestamp, resource labels, withoutTargetInfo, withoutScopeInfo.
  const serializer = new PrometheusSerializer(undefined, false, undefined, false, true);

  const spanProcessor = createSpanProcessor({ otlpEndpoint, spanExporter });
  const sdkTracerProvider = spanProcessor
    ? new SdkTracerProvider({ resource, spanProcessors: [spanProcessor] })
    : undefined;
  const tracerProvider = sdkTracerProvider ?? new ProxyTracerProvider();
  logger.info(
    { event: 'telemetry.started', traces: otlpEndpoint ? 'otlp' : spanExporter ? 'test' : 'off' },
    'telemetria iniciada',
  );

  return {
    serviceName,
    meterProvider,
    meter: meterProvider.getMeter(TELEMETRY_SCOPE),
    tracerProvider,
    tracer: tracerProvider.getTracer(TELEMETRY_SCOPE),
    collectMetrics: async () => {
      const { resourceMetrics, errors } = await reader.collect();
      for (const err of errors) {
        logger.warn({ event: 'telemetry.collect_failed', err }, 'falha ao coletar uma métrica');
      }
      return serializer.serialize(resourceMetrics);
    },
    shutdown: async () => {
      await Promise.all([meterProvider.shutdown(), sdkTracerProvider?.shutdown()]);
    },
  };
}

function createSpanProcessor({
  otlpEndpoint,
  spanExporter,
}: Pick<TelemetryOptions, 'otlpEndpoint' | 'spanExporter'>): SpanProcessor | undefined {
  if (spanExporter) return new SimpleSpanProcessor({ exporter: spanExporter });
  if (!otlpEndpoint) return undefined;
  const url = new URL('/v1/traces', otlpEndpoint).toString();
  return new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url }) });
}
