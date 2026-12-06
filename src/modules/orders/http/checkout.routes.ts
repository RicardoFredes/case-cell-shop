import type { OpenAPIHono } from '@hono/zod-openapi';
import { HttpResponse } from '../../../shared/http/helpers/response.helper.js';
import type { PlaceOrderUseCase } from '../use-cases/place-order.use-case.js';
import { checkoutRoute } from './checkout.openapi.js';

export type CheckoutRoutesDeps = { placeOrder: Pick<PlaceOrderUseCase, 'execute'> };

/** `POST /checkout`. Rota fina: valida, chama o caso de uso e responde `202` com `Location` do status. */
export function registerCheckoutRoutes(app: OpenAPIHono, { placeOrder }: CheckoutRoutesDeps): void {
  app.openapi(checkoutRoute, async (c) => {
    const { items } = c.req.valid('json');
    const { orderId, status, totalCents, currency } = await placeOrder.execute({ items });
    return HttpResponse.accepted(c, { orderId, status, totalCents, currency }, `/orders/${orderId}/status`);
  });
}
