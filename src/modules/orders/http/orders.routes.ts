import type { OpenAPIHono } from '@hono/zod-openapi';
import { IdempotencyKeyInvalidError, IdempotencyKeyMissingError } from '@/modules/orders/errors.js';
import { isFinalStatus } from '@/modules/orders/order-status.js';
import type { ForceOrderStatusUseCase } from '@/modules/orders/use-cases/force-order-status.use-case.js';
import type { GetOrderStatusUseCase } from '@/modules/orders/use-cases/get-order-status.use-case.js';
import type { PlaceOrderUseCase } from '@/modules/orders/use-cases/place-order.use-case.js';
import type { ReconcileOrdersUseCase } from '@/modules/orders/use-cases/reconcile-orders.use-case.js';
import { requireRequestContext } from '@/shared/http/context/request-context.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import { validationHook } from '@/shared/http/validation-hook.js';
import {
  checkoutRoute,
  forceOrderStatusRoute,
  orderStatusRoute,
  runReconciliationRoute,
} from './orders.openapi.js';

export type OrderRoutesDeps = {
  placeOrder: Pick<PlaceOrderUseCase, 'execute'>;
  getOrderStatus: Pick<GetOrderStatusUseCase, 'execute'>;
};

const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/** Suggested polling interval while the order is still being processed (async request-reply). */
const STATUS_POLL_INTERVAL_SECONDS = 2;

export function registerOrderRoutes(app: OpenAPIHono, { placeOrder, getOrderStatus }: OrderRoutesDeps): void {
  app.openapi(
    checkoutRoute,
    async (c) => {
      const { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey } = c.req.valid('header');
      const { items } = c.req.valid('json');
      const { correlationId } = requireRequestContext();
      const { order, replayed } = await placeOrder.execute({ idempotencyKey, items, correlationId });
      if (replayed) c.header('Idempotent-Replayed', 'true');
      const { orderId, status, totalCents, currency } = order;
      return HttpResponse.accepted(c, { orderId, status, totalCents, currency }, `/orders/${orderId}/status`);
    },
    // A bad Idempotency-Key is a 400 (IETF draft), not the 422 of a bad body; the rest keeps the default.
    (result, c) => {
      if (!result.success && result.target === 'header') {
        throw c.req.header(IDEMPOTENCY_KEY_HEADER) === undefined
          ? new IdempotencyKeyMissingError()
          : new IdempotencyKeyInvalidError();
      }
      validationHook(result);
    },
  );

  app.openapi(orderStatusRoute, async (c) => {
    const { orderId } = c.req.valid('param');
    const { status, paymentStatus, totalCents, currency, createdAt } = await getOrderStatus.execute({
      orderId,
    });
    c.header('Cache-Control', 'no-store');
    if (!isFinalStatus(status)) c.header('Retry-After', String(STATUS_POLL_INTERVAL_SECONDS));
    return HttpResponse.ok(c, { orderId, status, paymentStatus, totalCents, currency, createdAt });
  });
}

export type OrderDevtoolsRoutesDeps = {
  forceOrderStatus: Pick<ForceOrderStatusUseCase, 'execute'>;
  reconcileOrders: Pick<ReconcileOrdersUseCase, 'runOnce'>;
};

/** Development tools for orders; the app registers them only outside production. */
export function registerOrderDevtoolsRoutes(
  app: OpenAPIHono,
  { forceOrderStatus, reconcileOrders }: OrderDevtoolsRoutesDeps,
): void {
  app.openapi(forceOrderStatusRoute, async (c) => {
    const { orderId } = c.req.valid('param');
    const { status } = c.req.valid('json');
    return HttpResponse.ok(c, await forceOrderStatus.execute({ orderId, status }));
  });

  app.openapi(runReconciliationRoute, async (c) =>
    HttpResponse.ok(c, await reconcileOrders.runOnce({ ignoreSchedule: true })),
  );
}
