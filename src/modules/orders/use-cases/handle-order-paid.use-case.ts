import type { Counter, Meter, Tracer } from '@opentelemetry/api';
import { ErpInvoiceRejectedError, type ErpService } from '@/infra/erp/index.js';
import { NonRetryableMessageError, type QueueMessage } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { type OrderPaidEvent, OrderPaidEventSchema } from '@/modules/orders/events/order-paid.event.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';
import { TimeoutError, withTimeout } from '@/shared/async/with-timeout.js';
import { runWithRequestContext } from '@/shared/http/context/request-context.js';
import { noopMeter, noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';

type HandleOrderPaidDeps = {
  orders: Pick<
    OrderRepository,
    'findById' | 'claimInvoicing' | 'markInvoiced' | 'markReconciling' | 'markFailed'
  >;
  erp: Pick<ErpService, 'createInvoice'>;
  /** Deadline for the ERP to issue the invoice; past it the outcome is unknown. */
  erpTimeoutMs: number;
  logger: Logger;
  meter?: Meter;
  tracer?: Tracer;
};

/** `orders.invoicing.outcomes`: what the order ended in, or that the outcome could not be written. */
const RECORDED_OUTCOME = { INVOICED: 'invoiced', FAILED: 'rejected', RECONCILING: 'uncertain' } as const;

/** What the ERP call ended in, before it is recorded on the order. */
type InvoiceOutcome =
  | { status: 'INVOICED'; invoiceId: string }
  | { status: 'FAILED'; rejection: ErpInvoiceRejectedError }
  | { status: 'RECONCILING'; reason: 'timeout' | 'error'; err: unknown };

/**
 * Consumes `order.paid` and invoices the order in the ERP. The event only exists once the payment was
 * authorized, so no order is invoiced without one. Delivery is at-least-once and the ERP does not
 * deduplicate, so the order is claimed before the call: at most one ERP call per order, whatever the
 * number of deliveries.
 */
export class HandleOrderPaidUseCase {
  private readonly orders: HandleOrderPaidDeps['orders'];
  private readonly erp: HandleOrderPaidDeps['erp'];
  private readonly erpTimeoutMs: number;
  private readonly logger: Logger;
  private readonly tracer: Tracer;
  private readonly outcomes: Counter;

  constructor({
    orders,
    erp,
    erpTimeoutMs,
    logger,
    meter = noopMeter,
    tracer = noopTracer,
  }: HandleOrderPaidDeps) {
    this.orders = orders;
    this.erp = erp;
    this.erpTimeoutMs = erpTimeoutMs;
    this.logger = logger;
    this.tracer = tracer;
    this.outcomes = meter.createCounter('orders.invoicing.outcomes', {
      description: 'Desfechos do faturamento de pedidos no ERP',
    });
  }

  /** Runs with the checkout's correlation id, so worker logs join the request that placed the order. */
  execute(message: QueueMessage): Promise<void> {
    return runWithRequestContext({ requestId: message.id, correlationId: message.correlationId }, () =>
      withSpan(this.tracer, 'orders.invoice', () => this.handle(message)),
    );
  }

  private async handle(message: QueueMessage): Promise<void> {
    const parsed = OrderPaidEventSchema.safeParse(message.payload);
    if (!parsed.success) {
      this.logger.error(
        { event: 'order_event.invalid', messageId: message.id, issues: parsed.error.issues },
        'evento order.paid inválido; mensagem vai para a DLQ',
      );
      // A retry never fixes a malformed payload or an unknown version.
      throw new NonRetryableMessageError('invalid_payload', { cause: parsed.error });
    }
    const { orderId, eventId } = parsed.data;

    const order = await this.orders.findById(orderId);
    if (!order) {
      this.logger.error(
        { event: 'order_event.order_not_found', orderId, eventId },
        'evento order.paid de pedido inexistente; mensagem vai para a DLQ',
      );
      // The event is written in the same transaction as the order, so a retry cannot make it appear.
      throw new NonRetryableMessageError('order_not_found');
    }
    if (order.status !== 'PENDING') {
      this.logger.info(
        { event: 'order_event.duplicate', orderId, eventId, status: order.status },
        'evento de pedido já processado; ignorado',
      );
      return;
    }

    this.logger.info({ event: 'order_event.received', orderId, eventId }, 'pedido recebido pelo worker');

    if (!(await this.orders.claimInvoicing(orderId))) {
      this.logger.info(
        { event: 'order_event.duplicate', orderId, eventId, status: order.status },
        'faturamento do pedido já tem claim de outra delivery; ERP não chamado',
      );
      return;
    }
    await this.record(orderId, await this.callErp(parsed.data));
  }

  /** Only the ERP call is classified here; it never throws, so a retry cannot reach the ERP again. */
  private async callErp({ orderId, items, totalCents, currency }: OrderPaidEvent): Promise<InvoiceOutcome> {
    try {
      const { invoiceId } = await withTimeout(
        (signal) => this.erp.createInvoice({ orderId, items, totalCents, currency }, { signal }),
        { ms: this.erpTimeoutMs, operation: 'erp.createInvoice' },
      );
      return { status: 'INVOICED', invoiceId };
    } catch (err) {
      if (err instanceof ErpInvoiceRejectedError) return { status: 'FAILED', rejection: err };
      // Timeout is not failure: the invoice may have been issued, so the order waits for reconciliation.
      return { status: 'RECONCILING', reason: err instanceof TimeoutError ? 'timeout' : 'error', err };
    }
  }

  /**
   * A failure here is infrastructure (the ERP already answered): it is logged with the invoice id, so an
   * issued invoice is never lost, and rethrown for the queue to retry. The retry finds the claim and leaves
   * the order to reconciliation.
   */
  private async record(orderId: string, outcome: InvoiceOutcome): Promise<void> {
    try {
      await this.apply(orderId, outcome);
      this.outcomes.add(1, { outcome: RECORDED_OUTCOME[outcome.status] });
    } catch (err) {
      this.outcomes.add(1, { outcome: 'not_recorded' });
      this.logger.error(
        {
          event: 'order.outcome_not_recorded',
          orderId,
          outcome: outcome.status,
          invoiceId: outcome.status === 'INVOICED' ? outcome.invoiceId : undefined,
          err,
        },
        'falha ao gravar o desfecho do faturamento; pedido fica para a reconciliação',
      );
      throw err;
    }
  }

  private async apply(orderId: string, outcome: InvoiceOutcome): Promise<void> {
    switch (outcome.status) {
      case 'INVOICED':
        await this.orders.markInvoiced(orderId, outcome.invoiceId);
        this.logger.info(
          { event: 'order.invoiced', orderId, invoiceId: outcome.invoiceId },
          'pedido faturado no ERP',
        );
        return;
      case 'FAILED': {
        const { reason, erpMessage } = outcome.rejection;
        await this.orders.markFailed(orderId, reason);
        this.logger.warn(
          { event: 'order.invoice_rejected', orderId, reason, erpMessage },
          'ERP rejeitou o faturamento; pedido FAILED e estoque devolvido',
        );
        return;
      }
      case 'RECONCILING':
        await this.orders.markReconciling(orderId, outcome.reason);
        this.logger.warn(
          { event: 'order.invoice_uncertain', orderId, reason: outcome.reason, err: outcome.err },
          'resultado do faturamento incerto; pedido em RECONCILING',
        );
        return;
    }
  }
}
