import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { ErpCallOptions, ErpInvoiceRequest, ErpService, ErpUpdatedSinceQuery } from './erp.service.js';
import type { ErpHeldCalls } from './erp-held-calls.js';
import { ErpUnavailableError } from './errors.js';

export const ERP_OPERATIONS = [
  'listProducts',
  'listProductsUpdatedSince',
  'getProductsByIds',
  'createInvoice',
  'findInvoiceByOrderId',
] as const satisfies ReadonlyArray<keyof ErpService>;

export type ErpOperation = (typeof ERP_OPERATIONS)[number];

/** Rates are fractions of the affected calls (0 to 1) and add up to at most 1. */
export type ErpFaults = {
  latencyMs: number;
  /** Extra latency, uniform between 0 and this value. */
  latencyJitterMs: number;
  /** Rejects with `ErpUnavailableError`. */
  failureRate: number;
  /** Never answers: only ends when the caller's signal aborts (its timeout). */
  hangRate: number;
  /** Runs the call on the ERP (the side effect happens), then never answers. */
  lostResponseRate: number;
  /** Held in `ErpHeldCalls` until someone picks the outcome by hand; outlives the caller's timeout. */
  holdRate: number;
  /** Operations affected; the others pass straight through. */
  operations: ErpOperation[];
};

export const HEALTHY_ERP_FAULTS: ErpFaults = {
  latencyMs: 0,
  latencyJitterMs: 0,
  failureRate: 0,
  hangRate: 0,
  lostResponseRate: 0,
  holdRate: 0,
  operations: [...ERP_OPERATIONS],
};

/**
 * Current fault configuration, changed at runtime by the devtools route. In memory: it applies only to
 * this process (API and worker share it). The input is validated at the HTTP edge.
 */
export class ErpFaultSettings {
  private faults: ErpFaults = structuredClone(HEALTHY_ERP_FAULTS);
  private readonly logger: Logger;

  constructor({ logger }: { logger: Logger }) {
    this.logger = logger;
  }

  current(): ErpFaults {
    return structuredClone(this.faults);
  }

  update(faults: ErpFaults): ErpFaults {
    this.faults = structuredClone(faults);
    this.logger.warn(
      { event: 'erp.faults_changed', faults: this.faults },
      'falhas simuladas do ERP alteradas',
    );
    return this.current();
  }

  reset(): ErpFaults {
    return this.update(HEALTHY_ERP_FAULTS);
  }
}

type Fault = 'failure' | 'hang' | 'lost_response' | 'hold';

type UnstableErpOptions = {
  inner: ErpService;
  faults: ErpFaultSettings;
  /** Where calls drawn in `holdRate` wait for their outcome. */
  heldCalls: ErpHeldCalls;
  logger: Logger;
  /** Uniform in [0, 1). */
  random?: () => number;
  /** Must reject when the signal aborts and clear its timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * Decorator that makes any `ErpService` behave like the unstable legacy ERP: latency, failures, calls that
 * never answer and lost responses, as configured in `ErpFaultSettings`. Never installed in production.
 */
export class UnstableErpService implements ErpService {
  private readonly inner: ErpService;
  private readonly faults: ErpFaultSettings;
  private readonly heldCalls: ErpHeldCalls;
  private readonly logger: Logger;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor({
    inner,
    faults,
    heldCalls,
    logger,
    random = Math.random,
    sleep = defaultSleep,
  }: UnstableErpOptions) {
    this.inner = inner;
    this.faults = faults;
    this.heldCalls = heldCalls;
    this.logger = logger;
    this.random = random;
    this.sleep = sleep;
  }

  listProducts(page: { page: number; limit: number }, options?: ErpCallOptions) {
    return this.run('listProducts', null, options, (opts) => this.inner.listProducts(page, opts));
  }

  listProductsUpdatedSince(query: ErpUpdatedSinceQuery, options?: ErpCallOptions) {
    return this.run('listProductsUpdatedSince', null, options, (opts) =>
      this.inner.listProductsUpdatedSince(query, opts),
    );
  }

  getProductsByIds(ids: string[], options?: ErpCallOptions) {
    return this.run('getProductsByIds', null, options, (opts) => this.inner.getProductsByIds(ids, opts));
  }

  createInvoice(request: ErpInvoiceRequest, options?: ErpCallOptions) {
    return this.run('createInvoice', request.orderId, options, (opts) =>
      this.inner.createInvoice(request, opts),
    );
  }

  findInvoiceByOrderId(orderId: string, options?: ErpCallOptions) {
    return this.run('findInvoiceByOrderId', orderId, options, (opts) =>
      this.inner.findInvoiceByOrderId(orderId, opts),
    );
  }

  private async run<T>(
    operation: ErpOperation,
    orderId: string | null,
    options: ErpCallOptions | undefined,
    callWith: (options?: ErpCallOptions) => Promise<T>,
  ): Promise<T> {
    const signal = options?.signal;
    const call = () => callWith(options);
    const faults = this.faults.current();
    if (!faults.operations.includes(operation)) return call();

    signal?.throwIfAborted();
    const latencyMs =
      faults.latencyMs + (faults.latencyJitterMs > 0 ? this.random() * faults.latencyJitterMs : 0);
    if (latencyMs > 0) await this.sleep(latencyMs, signal);

    // One draw per call, over cumulative bands: failure, hang, lost response, then hold.
    const draw = this.random();
    const fault = pickFault(draw, faults);
    if (fault) this.logger.debug({ event: 'erp.fault_injected', operation, fault }, 'falha simulada no ERP');

    if (fault === 'failure') throw new ErpUnavailableError(operation);
    if (fault === 'hang') return waitForAbort(signal);
    if (fault === 'lost_response') {
      // The ERP applies the call; only the answer is lost.
      await call().catch(() => undefined);
      return waitForAbort(signal);
    }
    // Released after the caller gave up, the call still runs on the ERP: without the caller's signal.
    if (fault === 'hold') return this.heldCalls.hold(operation, orderId, signal, () => callWith());
    return call();
  }
}

function pickFault(
  draw: number,
  { failureRate, hangRate, lostResponseRate, holdRate }: ErpFaults,
): Fault | undefined {
  if (draw < failureRate) return 'failure';
  if (draw < failureRate + hangRate) return 'hang';
  if (draw < failureRate + hangRate + lostResponseRate) return 'lost_response';
  if (draw < failureRate + hangRate + lostResponseRate + holdRate) return 'hold';
  return undefined;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

/** Never resolves; rejects when the signal aborts. Every ERP caller passes the signal of its timeout. */
function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
