import type { QueueMessage } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { OrderPlacedEventSchema } from '@/modules/orders/events/order-placed.event.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';
import { runWithRequestContext } from '@/shared/http/context/request-context.js';

type HandleOrderPlacedDeps = {
  orders: Pick<OrderRepository, 'findById'>;
  logger: Logger;
};

/**
 * Consumes `order.placed`. Delivery is at-least-once, so the order status is the idempotency check: only a
 * `PENDING` order is processed, and a redelivered event for an order already past it is ignored.
 */
export class HandleOrderPlacedUseCase {
  private readonly orders: HandleOrderPlacedDeps['orders'];
  private readonly logger: Logger;

  constructor({ orders, logger }: HandleOrderPlacedDeps) {
    this.orders = orders;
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
  }
}
