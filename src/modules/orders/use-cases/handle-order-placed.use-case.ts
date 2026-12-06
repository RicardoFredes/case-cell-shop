import { ErpInvoiceRejectedError, type ErpService } from '@/infra/erp/index.js';
import type { QueueMessage } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { type OrderPlacedEvent, OrderPlacedEventSchema } from '@/modules/orders/events/order-placed.event.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';
import { TimeoutError, withTimeout } from '@/shared/async/with-timeout.js';
import { runWithRequestContext } from '@/shared/http/context/request-context.js';

type HandleOrderPlacedDeps = {
  orders: Pick<
    OrderRepository,
    'findById' | 'claimInvoicing' | 'markInvoiced' | 'markReconciling' | 'markFailed'
  >;
  erp: Pick<ErpService, 'createInvoice'>;
  /** Deadline for the ERP to issue the invoice; past it the outcome is unknown. */
  erpTimeoutMs: number;
  logger: Logger;
};

/**
 * Consumes `order.placed` and invoices the order in the ERP. Delivery is at-least-once and the ERP does not
 * deduplicate, so the order is claimed before the call: at most one ERP call per order, whatever the
 * number of deliveries.
 */
export class HandleOrderPlacedUseCase {
  private readonly orders: HandleOrderPlacedDeps['orders'];
  private readonly erp: HandleOrderPlacedDeps['erp'];
  private readonly erpTimeoutMs: number;
  private readonly logger: Logger;

  constructor({ orders, erp, erpTimeoutMs, logger }: HandleOrderPlacedDeps) {
    this.orders = orders;
    this.erp = erp;
    this.erpTimeoutMs = erpTimeoutMs;
    this.logger = logger;
  }

  /** Runs with the checkout's correlation id, so worker logs join the request that placed the order. */
  execute(message: QueueMessage): Promise<void> {
    return runWithRequestContext({ requestId: message.id, correlationId: message.correlationId }, () =>
      this.handle(message),
    );
  }

  private async handle(message: QueueMessage): Promise<void> {
    const parsed = OrderPlacedEventSchema.safeParse(message.payload);
    if (!parsed.success) {
      // Retrying never fixes a malformed payload or an unknown version.
      this.logger.error(
        { event: 'order_event.invalid', messageId: message.id, issues: parsed.error.issues },
        'evento order.placed inválido; mensagem descartada',
      );
      return;
    }
    const { orderId, eventId } = parsed.data;

    const order = await this.orders.findById(orderId);
    if (!order) {
      this.logger.error(
        { event: 'order_event.order_not_found', orderId, eventId },
        'evento order.placed de pedido inexistente; mensagem descartada',
      );
      return;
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
        'faturamento do pedido já reivindicado por outra entrega; ERP não chamado',
      );
      return;
    }
    await this.invoice(parsed.data);
  }

  /** Never rethrows: a redelivery would find the claim and could not call the ERP again anyway. */
  private async invoice({ orderId, items, totalCents, currency }: OrderPlacedEvent): Promise<void> {
    try {
      const { invoiceId } = await withTimeout(
        (signal) => this.erp.createInvoice({ orderId, items, totalCents, currency }, { signal }),
        { ms: this.erpTimeoutMs, operation: 'erp.createInvoice' },
      );
      await this.orders.markInvoiced(orderId, invoiceId);
      this.logger.info({ event: 'order.invoiced', orderId, invoiceId }, 'pedido faturado no ERP');
    } catch (err) {
      if (err instanceof ErpInvoiceRejectedError) {
        await this.orders.markFailed(orderId, err.reason);
        this.logger.warn(
          { event: 'order.invoice_rejected', orderId, reason: err.reason, erpMessage: err.erpMessage },
          'ERP rejeitou o faturamento; pedido FAILED e estoque devolvido',
        );
        return;
      }
      // Timeout is not failure: the invoice may have been issued, so the order waits for reconciliation.
      const reason = err instanceof TimeoutError ? 'timeout' : 'error';
      await this.orders.markReconciling(orderId, reason);
      this.logger.warn(
        { event: 'order.invoice_uncertain', orderId, reason, err },
        'resultado do faturamento incerto; pedido em RECONCILING',
      );
    }
  }
}
