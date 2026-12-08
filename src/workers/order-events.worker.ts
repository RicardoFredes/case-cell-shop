import { type Queue, routeByType } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import {
  type AuthorizePaymentUseCase,
  type HandleOrderPaidUseCase,
  ORDER_PAID,
  ORDER_PLACED,
} from '@/modules/orders/index.js';
import type { WorkerDefinition } from './background-worker.js';

type OrderEventsWorkerDeps = {
  queue: Pick<Queue, 'consume'>;
  authorizePayment: Pick<AuthorizePaymentUseCase, 'execute'>;
  handleOrderPaid: Pick<HandleOrderPaidUseCase, 'execute'>;
  /** Only for the router, which logs a message type nobody handles. */
  logger: Logger;
};

/**
 * Consumes the order events from the queue: `order.placed` authorizes the payment at the gateway, and the
 * `order.paid` that follows invoices the order in the ERP. One external call per message.
 */
export function orderEventsWorker({
  queue,
  authorizePayment,
  handleOrderPaid,
  logger,
}: OrderEventsWorkerDeps): WorkerDefinition {
  return {
    name: 'order-events',
    trigger: {
      type: 'queue',
      queue,
      handle: routeByType(
        {
          [ORDER_PLACED]: (message) => authorizePayment.execute(message),
          [ORDER_PAID]: (message) => handleOrderPaid.execute(message),
        },
        logger,
      ),
    },
  };
}
