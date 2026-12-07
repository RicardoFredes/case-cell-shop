import type { Counter, Meter, Tracer } from '@opentelemetry/api';
import { ErpInvoiceRejectedError, type ErpService } from '@/infra/erp/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import type {
  OrderRepository,
  ReconciliationCandidate,
} from '@/modules/orders/repositories/order.repository.js';
import { backoffDelayMs } from '@/shared/async/backoff.js';
import { TimeoutError, withTimeout } from '@/shared/async/with-timeout.js';
import { ALERTABLE_LOG_EVENTS } from '@/shared/observability/log-events.js';
import { noopMeter, noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';

type ReconcileOrdersDeps = {
  orders: Pick<
    OrderRepository,
    | 'claimForReconciliation'
    | 'renewReconciliationLease'
    | 'reclaimInvoicing'
    | 'resolveInvoiced'
    | 'resolveFailed'
    | 'scheduleReconciliation'
  >;
  erp: Pick<ErpService, 'findInvoiceByOrderId' | 'createInvoice'>;
  logger: Logger;
  /** Deadline for the ERP to say whether the order has an invoice. */
  lookupTimeoutMs: number;
  /** Deadline for the ERP to issue the invoice again. */
  invoiceTimeoutMs: number;
  /** Minimum age of the last invoicing claim before an order is reconciled. */
  settleMs: number;
  batchSize: number;
  maxAttempts: number;
  retry: { baseMs: number; maxMs: number };
  /** Uniform in [0, 1), for the backoff jitter. */
  random?: () => number;
  meter?: Meter;
  tracer?: Tracer;
};

export type ReconciliationSummary = {
  /** The ERP already had the invoice. */
  invoiced: number;
  /** The ERP had none and issued it now. */
  reinvoiced: number;
  failed: number;
  /** Nothing decided; tried again in a later cycle. */
  retried: number;
  /** Out of attempts without a confirmation from the ERP: left to operations. */
  exhausted: number;
};

type Outcome = keyof ReconciliationSummary | 'skipped';

const REASON_EXHAUSTED = 'reconciliation_exhausted';

/**
 * Settles orders whose invoice outcome is unknown. The ERP does not deduplicate, so it always asks the ERP
 * whether the invoice exists before invoicing again, and invoices again only under a fresh committed claim.
 * Each order gets at most one decision per cycle; a retry always waits for a later cycle.
 */
export class ReconcileOrdersUseCase {
  private readonly deps: ReconcileOrdersDeps;
  private readonly random: () => number;
  private readonly tracer: Tracer;
  private readonly outcomes: Counter;

  constructor(deps: ReconcileOrdersDeps) {
    this.deps = deps;
    this.random = deps.random ?? Math.random;
    this.tracer = deps.tracer ?? noopTracer;
    this.outcomes = (deps.meter ?? noopMeter).createCounter('orders.reconciliation.outcomes', {
      description: 'Desfechos de cada tentativa de reconciliação de pedido',
    });
  }

  /** `ignoreSchedule` takes every uncertain order now, past the settle window and backoff (devtools only). */
  async runOnce({
    ignoreSchedule = false,
  }: {
    ignoreSchedule?: boolean;
  } = {}): Promise<ReconciliationSummary> {
    const { orders, settleMs, batchSize, maxAttempts, logger } = this.deps;
    const candidates = await orders.claimForReconciliation({
      settleMs: ignoreSchedule ? 0 : settleMs,
      leaseMs: settleMs,
      limit: batchSize,
      maxAttempts,
      ignoreSchedule,
    });

    const summary: ReconciliationSummary = {
      invoiced: 0,
      reinvoiced: 0,
      failed: 0,
      retried: 0,
      exhausted: 0,
    };
    if (candidates.length === 0) return summary;

    // A span only for cycles with work: an idle cycle every few seconds would bury the useful traces.
    await withSpan(
      this.tracer,
      'orders.reconcile_cycle',
      async () => {
        for (const candidate of candidates) {
          const outcome = await withSpan(this.tracer, 'orders.reconcile', async (span) => {
            const result = await this.reconcileSafely(candidate);
            span.setAttribute('outcome', result);
            return result;
          });
          if (outcome === 'skipped') continue;
          summary[outcome] += 1;
          this.outcomes.add(1, { outcome });
        }
      },
      { 'reconciliation.candidates': candidates.length },
    );
    logger.debug({ event: 'reconciliation.cycle', ...summary }, 'ciclo de reconciliação concluído');
    return summary;
  }

  /** One order's failure (e.g. the database) never stops the cycle; its lease keeps it out until it expires. */
  private async reconcileSafely(candidate: ReconciliationCandidate): Promise<Outcome> {
    try {
      return await this.reconcile(candidate, candidate.attempts + 1);
    } catch (err) {
      this.deps.logger.error(
        { event: 'reconciliation.order_failed', orderId: candidate.orderId, err },
        'falha ao reconciliar o pedido; volta quando o lease vencer',
      );
      return 'skipped';
    }
  }

  private async reconcile(candidate: ReconciliationCandidate, attempt: number): Promise<Outcome> {
    const { orders, erp, lookupTimeoutMs, maxAttempts, settleMs, logger } = this.deps;
    const { orderId } = candidate;

    // The lease was written for the whole batch, but the batch is settled one order at a time and may
    // outlive it. Renewing per order, only if the lease is still ours, keeps a second cycle from invoicing
    // the same order: the ERP does not deduplicate.
    if (!(await orders.renewReconciliationLease(orderId, candidate.leaseToken, settleMs))) {
      logger.debug(
        { event: 'reconciliation.lease_lost', orderId },
        'lease do pedido expirou no meio do ciclo; outro ciclo assumiu',
      );
      return 'skipped';
    }

    let found: { invoiceId: string } | null;
    try {
      found = await withTimeout((signal) => erp.findInvoiceByOrderId(orderId, { signal }), {
        ms: lookupTimeoutMs,
        operation: 'erp.findInvoiceByOrderId',
      });
    } catch (err) {
      return this.retryLater(candidate, attempt, 'lookup', err);
    }

    // Every transition below is conditional: `false` means someone else settled the order meanwhile, so
    // this cycle changed nothing and reports nothing.
    if (found) {
      if (!(await orders.resolveInvoiced(orderId, found.invoiceId))) return 'skipped';
      this.logReconciled(orderId, attempt, 'found_invoice', { invoiceId: found.invoiceId });
      return 'invoiced';
    }

    // The ERP confirmed there is no invoice: failing now returns the stock without risking a billed order.
    if (attempt >= maxAttempts) {
      if (!(await orders.resolveFailed(orderId, REASON_EXHAUSTED))) return 'skipped';
      this.logReconciled(orderId, attempt, 'failed', { reason: REASON_EXHAUSTED });
      return 'failed';
    }

    return this.invoiceAgain(candidate, attempt);
  }

  private async invoiceAgain(candidate: ReconciliationCandidate, attempt: number): Promise<Outcome> {
    const { orders, erp, invoiceTimeoutMs, logger } = this.deps;
    const { orderId, items, totalCents, currency } = candidate;

    // Committed before the call: if this process dies mid-call, the next cycle waits the settle window
    // again and asks the ERP first.
    if (!(await orders.reclaimInvoicing(orderId))) return 'skipped';

    try {
      const { invoiceId } = await withTimeout(
        (signal) => erp.createInvoice({ orderId, items, totalCents, currency }, { signal }),
        { ms: invoiceTimeoutMs, operation: 'erp.createInvoice' },
      );
      if (!(await orders.resolveInvoiced(orderId, invoiceId))) {
        // The ERP now holds an invoice the order does not point to: only a person can cancel it there.
        logger.error(
          { event: 'reconciliation.duplicate_invoice', orderId, invoiceId, attempt },
          'nota emitida para um pedido que outro fluxo já tinha resolvido; cancelar a nota no ERP',
        );
        return 'skipped';
      }
      this.logReconciled(orderId, attempt, 'reinvoiced', { invoiceId });
      return 'reinvoiced';
    } catch (err) {
      if (err instanceof ErpInvoiceRejectedError) {
        if (!(await orders.resolveFailed(orderId, err.reason))) return 'skipped';
        this.logReconciled(orderId, attempt, 'failed', { reason: err.reason, erpMessage: err.erpMessage });
        return 'failed';
      }
      return this.retryLater(candidate, attempt, 'invoice', err);
    }
  }

  /** Timeout is not failure: nothing is decided, and the order waits for a later cycle. */
  private async retryLater(
    { orderId }: ReconciliationCandidate,
    attempt: number,
    stage: 'lookup' | 'invoice',
    err: unknown,
  ): Promise<Outcome> {
    const { orders, settleMs, maxAttempts, retry, logger } = this.deps;
    const reason = `${stage}_${err instanceof TimeoutError ? 'timeout' : 'error'}`;
    const delayMs = Math.max(settleMs, backoffDelayMs(attempt, { ...retry, random: this.random }));
    await orders.scheduleReconciliation(orderId, { attempts: attempt, delayMs, reason });
    logger.warn(
      { event: 'reconciliation.attempt_failed', orderId, attempt, stage, reason, err },
      'tentativa de reconciliação sem desfecho; pedido continua RECONCILING',
    );

    if (attempt < maxAttempts) return 'retried';
    logger.error(
      { event: ALERTABLE_LOG_EVENTS.reconciliationExhausted, orderId, attempt },
      'tentativas de reconciliação esgotadas sem confirmação do ERP; pedido precisa de operação',
    );
    return 'exhausted';
  }

  private logReconciled(
    orderId: string,
    attempt: number,
    outcome: 'found_invoice' | 'reinvoiced' | 'failed',
    details: Record<string, unknown>,
  ): void {
    this.deps.logger.info(
      { event: 'order.reconciled', orderId, attempt, outcome, ...details },
      'pedido reconciliado com o ERP',
    );
  }
}
