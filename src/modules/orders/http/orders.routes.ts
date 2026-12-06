import type { OpenAPIHono } from '@hono/zod-openapi';
import { HttpResponse } from '../../../shared/http/helpers/response.helper.js';
import type { PlaceOrderUseCase } from '../use-cases/place-order.use-case.js';
import { checkoutRoute } from './orders.openapi.js';

export type OrderRoutesDeps = { placeOrder: Pick<PlaceOrderUseCase, 'execute'> };

export function registerOrderRoutes(app: OpenAPIHono, { placeOrder }: OrderRoutesDeps): void {
  app.openapi(checkoutRoute, async (c) => {
    const { items } = c.req.valid('json');
    const { orderId, status, totalCents, currency } = await placeOrder.execute({ items });
    return HttpResponse.accepted(c, { orderId, status, totalCents, currency }, `/orders/${orderId}/status`);
  });
}
