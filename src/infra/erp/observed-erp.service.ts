import {
  type Histogram,
  type Meter,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
} from '@opentelemetry/api';
import { DURATION_SECONDS_BUCKETS } from '@/shared/observability/buckets.js';
import { recordError } from '@/shared/observability/with-span.js';
import type {
  ErpCallOptions,
  ErpInvoice,
  ErpInvoiceRequest,
  ErpService,
  ErpUpdatedSinceQuery,
} from './erp.service.js';
import { ErpInvoiceRejectedError } from './errors.js';
import type { ErpOperation } from './unstable-erp.service.js';

export type ErpCallOutcome = 'success' | 'error' | 'timeout' | 'rejected';

/**
 * Measures every ERP call (`erp.client.duration`, by operation and outcome) and opens a client span for it.
 * Wraps the outermost ERP, so simulated faults and held calls are measured like real ones.
 *
 * A call the caller gave up on (its signal aborted) is recorded as `timeout` the moment it aborts, even if
 * the ERP never answers: the duration is what the caller waited.
 */
export class ObservedErpService implements ErpService {
  private readonly inner: ErpService;
  private readonly tracer: Tracer;
  private readonly duration: Histogram;

  constructor({ inner, meter, tracer }: { inner: ErpService; meter: Meter; tracer: Tracer }) {
    this.inner = inner;
    this.tracer = tracer;
    this.duration = meter.createHistogram('erp.client.duration', {
      description: 'Duração das chamadas ao ERP',
      unit: 's',
      advice: { explicitBucketBoundaries: DURATION_SECONDS_BUCKETS },
    });
  }

  listProducts(page: { page: number; limit: number }, options?: ErpCallOptions) {
    return this.observe('listProducts', options, () => this.inner.listProducts(page, options));
  }

  listProductsUpdatedSince(query: ErpUpdatedSinceQuery, options?: ErpCallOptions) {
    return this.observe('listProductsUpdatedSince', options, () =>
      this.inner.listProductsUpdatedSince(query, options),
    );
  }

  getProductsByIds(ids: string[], options?: ErpCallOptions) {
    return this.observe('getProductsByIds', options, () => this.inner.getProductsByIds(ids, options));
  }

  createInvoice(request: ErpInvoiceRequest, options?: ErpCallOptions): Promise<ErpInvoice> {
    return this.observe('createInvoice', options, () => this.inner.createInvoice(request, options));
  }

  findInvoiceByOrderId(orderId: string, options?: ErpCallOptions): Promise<ErpInvoice | null> {
    return this.observe('findInvoiceByOrderId', options, () =>
      this.inner.findInvoiceByOrderId(orderId, options),
    );
  }

  private observe<T>(
    operation: ErpOperation,
    options: ErpCallOptions | undefined,
    call: () => Promise<T>,
  ): Promise<T> {
    return this.tracer.startActiveSpan(
      `erp.${operation}`,
      { kind: SpanKind.CLIENT, attributes: { 'erp.operation': operation } },
      async (span) => {
        const startedAt = performance.now();
        let recorded = false;
        const finish = (outcome: ErpCallOutcome, err?: unknown) => {
          if (recorded) return;
          recorded = true;
          options?.signal?.removeEventListener('abort', onAbort);
          this.duration.record((performance.now() - startedAt) / 1000, {
            'erp.operation': operation,
            outcome,
          });
          endSpan(span, outcome, err);
        };
        const onAbort = () => finish('timeout', options?.signal?.reason);
        options?.signal?.addEventListener('abort', onAbort, { once: true });

        try {
          const result = await call();
          finish('success');
          return result;
        } catch (err) {
          finish(classify(err, options?.signal), err);
          throw err;
        }
      },
    );
  }
}

function classify(err: unknown, signal: AbortSignal | undefined): ErpCallOutcome {
  if (signal?.aborted) return 'timeout';
  if (err instanceof ErpInvoiceRejectedError) return 'rejected';
  return 'error';
}

function endSpan(span: Span, outcome: ErpCallOutcome, err: unknown): void {
  span.setAttribute('outcome', outcome);
  // A rejection is a final business answer from the ERP, not a fault of the call.
  if (outcome === 'rejected') span.setStatus({ code: SpanStatusCode.OK });
  else if (outcome !== 'success') recordError(span, err ?? new Error(outcome));
  span.end();
}
