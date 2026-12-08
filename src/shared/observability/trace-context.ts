import { context, propagation } from '@opentelemetry/api';

/** The active trace as W3C headers, or `undefined` when there is none to continue. */
export function activeTraceContext(): Record<string, string> | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return Object.keys(carrier).length > 0 ? carrier : undefined;
}
