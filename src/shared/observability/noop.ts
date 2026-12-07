import { createNoopMeter, type Meter, ProxyTracerProvider, type Tracer } from '@opentelemetry/api';

/** Defaults for unit tests that do not assert on telemetry; the composition root always passes real ones. */
export const noopMeter: Meter = createNoopMeter();
export const noopTracer: Tracer = new ProxyTracerProvider().getTracer('noop');
