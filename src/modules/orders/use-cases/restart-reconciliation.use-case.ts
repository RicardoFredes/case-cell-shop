import type { Tracer } from '@opentelemetry/api';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';
import { noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';
import { applyOrderOpsAction } from './order-ops-action.js';

type RestartReconciliationDeps = {
  orders: Pick<OrderRepository, 'findById' | 'restartReconciliation'>;
  logger: Logger;
  tracer?: Tracer;
};

/** Gives an uncertain order back to the job, which asks the ERP for the invoice before invoicing again. */
export class RestartReconciliationUseCase {
  private readonly deps: RestartReconciliationDeps;
  private readonly tracer: Tracer;

  constructor(deps: RestartReconciliationDeps) {
    this.deps = deps;
    this.tracer = deps.tracer ?? noopTracer;
  }

  execute({ orderId }: { orderId: string }): Promise<void> {
    const { orders } = this.deps;
    return withSpan(
      this.tracer,
      'orders.ops.restart_reconciliation',
      () =>
        applyOrderOpsAction(this.deps, {
          orderId,
          action: 'order.reconciliation_restart',
          transition: () => orders.restartReconciliation(orderId),
        }),
      { 'order.id': orderId },
    );
  }
}
