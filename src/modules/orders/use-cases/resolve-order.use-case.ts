import type { Tracer } from '@opentelemetry/api';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { OrderRepository } from '@/modules/orders/repositories/order.repository.js';
import { noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';
import { applyOrderOpsAction } from './order-ops-action.js';

/** Status reason of an order an operator settled; tells it apart from the job's outcomes. */
const MANUAL_REASON = 'manual';

/**
 * `INVOICED` with the invoice the operator found in the ERP, or `FAILED` (stock returned) with a note on why:
 * the invoice may still exist, so someone has to own that decision.
 */
export type ResolveOrderInput =
  | { orderId: string; status: 'INVOICED'; invoiceId: string; note?: string }
  | { orderId: string; status: 'FAILED'; note: string };

type ResolveOrderDeps = {
  orders: Pick<OrderRepository, 'findById' | 'resolveInvoiced' | 'resolveFailed'>;
  logger: Logger;
  tracer?: Tracer;
};

/** Never calls the ERP: the same conditional transitions as the job, so only one of them settles the order. */
export class ResolveOrderUseCase {
  private readonly deps: ResolveOrderDeps;
  private readonly tracer: Tracer;

  constructor(deps: ResolveOrderDeps) {
    this.deps = deps;
    this.tracer = deps.tracer ?? noopTracer;
  }

  execute(input: ResolveOrderInput): Promise<void> {
    const { orders } = this.deps;
    const transition =
      input.status === 'INVOICED'
        ? () => orders.resolveInvoiced(input.orderId, input.invoiceId, MANUAL_REASON)
        : () => orders.resolveFailed(input.orderId, MANUAL_REASON);
    return withSpan(
      this.tracer,
      'orders.ops.resolve',
      () =>
        applyOrderOpsAction(this.deps, {
          orderId: input.orderId,
          action: `order.resolve_${input.status.toLowerCase()}`,
          note: input.note,
          transition,
        }),
      { 'order.id': input.orderId, 'order.status': input.status },
    );
  }
}
