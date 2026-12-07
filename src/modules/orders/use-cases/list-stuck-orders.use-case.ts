import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';

type ListStuckOrdersDeps = {
  orders: Pick<OrderRepository, 'findStuck'>;
  /** The reconciliation limit: an order that spent this many attempts is out of the job. */
  maxAttempts: number;
};

export class ListStuckOrdersUseCase {
  private readonly deps: ListStuckOrdersDeps;

  constructor(deps: ListStuckOrdersDeps) {
    this.deps = deps;
  }

  execute({ page, limit }: { page: number; limit: number }) {
    return this.deps.orders.findStuck({ maxAttempts: this.deps.maxAttempts, page, limit });
  }
}
