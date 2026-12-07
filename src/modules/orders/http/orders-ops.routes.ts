import type { OpenAPIHono } from '@hono/zod-openapi';
import type { ListStuckOrdersUseCase } from '@/modules/orders/use-cases/list-stuck-orders.use-case.js';
import type { ResolveOrderUseCase } from '@/modules/orders/use-cases/resolve-order.use-case.js';
import type { RestartReconciliationUseCase } from '@/modules/orders/use-cases/restart-reconciliation.use-case.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import { listStuckOrdersRoute, resolveOrderRoute, restartReconciliationRoute } from './orders-ops.openapi.js';

export type OrderOpsRoutesDeps = {
  listStuckOrders: Pick<ListStuckOrdersUseCase, 'execute'>;
  restartReconciliation: Pick<RestartReconciliationUseCase, 'execute'>;
  resolveOrder: Pick<ResolveOrderUseCase, 'execute'>;
};

/** Operator actions on orders with no invoice outcome; the app registers them only with devtools on. */
export function registerOrderOpsRoutes(app: OpenAPIHono, deps: OrderOpsRoutesDeps): void {
  app.openapi(listStuckOrdersRoute, async (c) => {
    const query = c.req.valid('query');
    const { items, totalItems } = await deps.listStuckOrders.execute(query);
    return HttpResponse.paginated(c, { items, page: query.page, limit: query.limit, totalItems });
  });

  app.openapi(restartReconciliationRoute, async (c) => {
    const { orderId } = c.req.valid('param');
    await deps.restartReconciliation.execute({ orderId });
    return HttpResponse.ok(c, { orderId, status: 'RECONCILING' as const });
  });

  app.openapi(resolveOrderRoute, async (c) => {
    const { orderId } = c.req.valid('param');
    const body = c.req.valid('json');
    await deps.resolveOrder.execute({ orderId, ...body });
    return HttpResponse.ok(c, { orderId, status: body.status });
  });
}
