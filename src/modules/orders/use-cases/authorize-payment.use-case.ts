import { randomUUID } from 'node:crypto';
import type { Counter, Meter, Tracer } from '@opentelemetry/api';
import type { PaymentGateway } from '@/infra/payment/index.js';
import { NonRetryableMessageError, type QueueMessage } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { ORDER_PAID, type OrderPaidEvent } from '@/modules/orders/events/order-paid.event.js';
import { type OrderPlacedEvent, OrderPlacedEventSchema } from '@/modules/orders/events/order-placed.event.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';
import { TimeoutError, withTimeout } from '@/shared/async/with-timeout.js';
import { runWithRequestContext } from '@/shared/http/context/request-context.js';
import { noopMeter, noopTracer } from '@/shared/observability/noop.js';
import { activeTraceContext } from '@/shared/observability/trace-context.js';
import { withSpan } from '@/shared/observability/with-span.js';

type AuthorizePaymentDeps = {
  orders: Pick<OrderRepository, 'findById' | 'markPaymentAuthorized'>;
  payments: Pick<PaymentGateway, 'authorize'>;
  /** Deadline for the gateway to answer; past it the message goes back to the queue. */
  paymentTimeoutMs: number;
  logger: Logger;
  /** Clock for the `occurredAt` of the `order.paid` event. */
  now?: () => Date;
  meter?: Meter;
  tracer?: Tracer;
};

/**
 * Consumes `order.placed` and authorizes the payment at the gateway. The gateway deduplicates by `orderId`,
 * so the order needs no claim: a delivery that failed or timed out is simply repeated by the queue, and the
 * repeated call gets the same authorization. The authorization and the `order.paid` event are recorded
 * together, which is what hands the order over to invoicing.
 */
export class AuthorizePaymentUseCase {
  private readonly orders: AuthorizePaymentDeps['orders'];
  private readonly payments: AuthorizePaymentDeps['payments'];
  private readonly paymentTimeoutMs: number;
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly tracer: Tracer;
  private readonly outcomes: Counter;

  constructor({
    orders,
    payments,
    paymentTimeoutMs,
    logger,
    now = () => new Date(),
    meter = noopMeter,
    tracer = noopTracer,
  }: AuthorizePaymentDeps) {
    this.orders = orders;
    this.payments = payments;
    this.paymentTimeoutMs = paymentTimeoutMs;
    this.logger = logger;
    this.now = now;
    this.tracer = tracer;
    this.outcomes = meter.createCounter('orders.payment.outcomes', {
      description: 'Desfechos da autorização de pagamento dos pedidos',
    });
  }

  /** Runs with the checkout's correlation id, so worker logs join the request that placed the order. */
  execute(message: QueueMessage): Promise<void> {
    return runWithRequestContext({ requestId: message.id, correlationId: message.correlationId }, () =>
      withSpan(this.tracer, 'orders.authorize_payment', () => this.handle(message)),
    );
  }

  private async handle(message: QueueMessage): Promise<void> {
    const parsed = OrderPlacedEventSchema.safeParse(message.payload);
    if (!parsed.success) {
      this.logger.error(
        { event: 'order_event.invalid', messageId: message.id, issues: parsed.error.issues },
        'evento order.placed inválido; mensagem vai para a DLQ',
      );
      // A retry never fixes a malformed payload or an unknown version.
      throw new NonRetryableMessageError('invalid_payload', { cause: parsed.error });
    }
    const placed = parsed.data;
    const { orderId, eventId } = placed;

    const order = await this.orders.findById(orderId);
    if (!order) {
      this.logger.error(
        { event: 'order_event.order_not_found', orderId, eventId },
        'evento order.placed de pedido inexistente; mensagem vai para a DLQ',
      );
      // The event is written in the same transaction as the order, so a retry cannot make it appear.
      throw new NonRetryableMessageError('order_not_found');
    }
    if (order.status !== 'PENDING' || order.paymentStatus !== null) {
      this.logger.info(
        {
          event: 'order_event.duplicate',
          orderId,
          eventId,
          status: order.status,
          paymentStatus: order.paymentStatus,
        },
        'pedido já tem pagamento ou desfecho; gateway não chamado',
      );
      return;
    }

    const paymentId = await this.authorize(placed);
    const recorded = await this.orders.markPaymentAuthorized(orderId, {
      paymentId,
      event: this.paidEventOf(placed, paymentId),
      correlationId: message.correlationId,
      traceContext: activeTraceContext() ?? message.traceContext,
    });
    // `false`: a concurrent delivery got the same authorization and recorded it first.
    if (!recorded) return;
    this.outcomes.add(1, { outcome: 'authorized' });
    this.logger.info({ event: 'payment.authorized', orderId, paymentId }, 'pagamento autorizado no gateway');
  }

  /** Timeout is not failure: the order stays `PENDING` and the queue delivers the message again. */
  private async authorize({ orderId, totalCents, currency }: OrderPlacedEvent): Promise<string> {
    try {
      const { paymentId } = await withTimeout(
        (signal) => this.payments.authorize({ orderId, totalCents, currency }, { signal }),
        { ms: this.paymentTimeoutMs, operation: 'payment.authorize' },
      );
      return paymentId;
    } catch (err) {
      this.outcomes.add(1, { outcome: 'uncertain' });
      this.logger.warn(
        {
          event: 'payment.authorize_uncertain',
          orderId,
          reason: err instanceof TimeoutError ? 'timeout' : 'error',
          err,
        },
        'autorização do pagamento sem resposta; a mensagem volta para a queue',
      );
      throw err;
    }
  }

  private paidEventOf(placed: OrderPlacedEvent, paymentId: string): OrderPaidEvent {
    return {
      eventId: randomUUID(),
      type: ORDER_PAID,
      version: 1,
      occurredAt: this.now().toISOString(),
      orderId: placed.orderId,
      totalCents: placed.totalCents,
      currency: placed.currency,
      items: placed.items,
      paymentId,
    };
  }
}
