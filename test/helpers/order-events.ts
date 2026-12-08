import { and, eq } from 'drizzle-orm';
import { expect, vi } from 'vitest';
import type { AppDatabase } from '@/infra/database/client.js';
import type { OutboxRelay } from '@/infra/database/outbox-relay.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { type MessageHandler, type QueueMessage, routeByType } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import {
  type AuthorizePaymentUseCase,
  type HandleOrderPaidUseCase,
  ORDER_PAID,
  ORDER_PLACED,
} from '@/modules/orders/index.js';

type OrderEventUseCases = {
  authorizePayment: Pick<AuthorizePaymentUseCase, 'execute'>;
  handleOrderPaid: Pick<HandleOrderPaidUseCase, 'execute'>;
};

/** The consumer of the order events, as the `order-events` worker wires it. */
export function orderEventsHandler(useCases: OrderEventUseCases, logger: Logger): MessageHandler {
  return routeByType(
    {
      [ORDER_PLACED]: (message) => useCases.authorizePayment.execute(message),
      [ORDER_PAID]: (message) => useCases.handleOrderPaid.execute(message),
    },
    logger,
  );
}

/** The outbox event of the given type for an order, as the message the queue would deliver. */
export async function orderEventMessage(
  db: AppDatabase,
  orderId: string,
  type: string,
): Promise<QueueMessage> {
  const [event] = await db
    .select()
    .from(outboxEvents)
    .where(and(eq(outboxEvents.aggregateId, orderId), eq(outboxEvents.type, type)));
  if (!event) throw new Error(`esperava o evento ${type} do pedido no outbox`);
  return { id: event.id, type: event.type, payload: event.payload, correlationId: event.correlationId };
}

/** Authorizes the payment from the order's `order.placed` and returns the `order.paid` message it wrote. */
export async function authorizeOrderPayment(
  db: AppDatabase,
  useCases: Pick<OrderEventUseCases, 'authorizePayment'>,
  orderId: string,
): Promise<QueueMessage> {
  await useCases.authorizePayment.execute(await orderEventMessage(db, orderId, ORDER_PLACED));
  return orderEventMessage(db, orderId, ORDER_PAID);
}

/** The worker side of an order run by hand, each event handled once: payment, then invoicing. */
export async function handleOrderEvents(
  db: AppDatabase,
  useCases: OrderEventUseCases,
  orderId: string,
): Promise<void> {
  await useCases.handleOrderPaid.execute(await authorizeOrderPayment(db, useCases, orderId));
}

/**
 * Two relay cycles: the first publishes `order.placed`; the second waits for the `order.paid` that the
 * payment handler writes once the queue delivers the first.
 */
export async function relayOrderEvents(relay: Pick<OutboxRelay, 'runOnce'>): Promise<void> {
  await relay.runOnce();
  await vi.waitFor(async () => expect(await relay.runOnce()).toBeGreaterThan(0), {
    timeout: 5_000,
    interval: 5,
  });
}
