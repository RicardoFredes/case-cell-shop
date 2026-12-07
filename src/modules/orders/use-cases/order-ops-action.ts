import type { Logger } from '@/infra/telemetry/logger.js';
import { OrderNotFoundError, OrderNotUncertainError } from '@/modules/orders/errors.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';

/**
 * Runs a conditional transition on an uncertain order and logs it as an operator action. When nothing
 * changed, tells a missing order (404) from one that already left the uncertain state (409).
 */
export async function applyOrderOpsAction(
  { orders, logger }: { orders: Pick<OrderRepository, 'findById'>; logger: Logger },
  {
    orderId,
    action,
    note,
    transition,
  }: {
    orderId: string;
    action: string;
    note?: string;
    transition: () => Promise<boolean>;
  },
): Promise<void> {
  if (!(await transition())) {
    if (!(await orders.findById(orderId))) throw new OrderNotFoundError();
    throw new OrderNotUncertainError();
  }
  logger.warn(
    { event: 'ops.action', action, targetType: 'order', targetId: orderId, note },
    'ação de operação aplicada ao pedido',
  );
}
