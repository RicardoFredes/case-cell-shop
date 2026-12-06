import { randomUUID } from 'node:crypto';
import { OrderNotFoundError, OrderNotPendingError } from '@/modules/orders/errors.js';
import type { OrderStatus } from '@/modules/orders/order-status.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';

/** Recorded as the reason (and invoice id prefix), so forced orders are easy to tell apart in the database. */
const DEVTOOLS_REASON = 'devtools';

export type ForcedOrderStatus = Exclude<OrderStatus, 'PENDING'>;

export type ForceOrderStatusInput = { orderId: string; status: ForcedOrderStatus };

type ForceOrderStatusDeps = {
  orders: Pick<OrderRepository, 'findById' | 'markInvoiced' | 'markReconciling' | 'markFailed'>;
};

/**
 * Development tool: forces one of the worker's outcomes on a `PENDING` order. Goes through the same
 * repository transitions (FAILED returns the stock), never a free update that would leave the data
 * inconsistent.
 */
export class ForceOrderStatusUseCase {
  private readonly orders: ForceOrderStatusDeps['orders'];

  constructor({ orders }: ForceOrderStatusDeps) {
    this.orders = orders;
  }

  async execute({
    orderId,
    status,
  }: ForceOrderStatusInput): Promise<{ orderId: string; status: ForcedOrderStatus }> {
    if (!(await this.orders.findById(orderId))) throw new OrderNotFoundError();
    if (!(await this.transition(orderId, status))) throw new OrderNotPendingError();
    return { orderId, status };
  }

  private transition(orderId: string, status: ForcedOrderStatus): Promise<boolean> {
    switch (status) {
      case 'INVOICED':
        return this.orders.markInvoiced(orderId, `${DEVTOOLS_REASON}-${randomUUID()}`);
      case 'RECONCILING':
        return this.orders.markReconciling(orderId, DEVTOOLS_REASON);
      case 'FAILED':
        return this.orders.markFailed(orderId, DEVTOOLS_REASON);
    }
  }
}
