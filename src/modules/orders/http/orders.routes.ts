import type { OpenAPIHono } from '@hono/zod-openapi';
import { HttpResponse } from '../../../shared/http/helpers/response.helper.js';
import { validationHook } from '../../../shared/http/validation-hook.js';
import { IdempotencyKeyInvalidError, IdempotencyKeyMissingError } from '../errors.js';
import type { PlaceOrderUseCase } from '../use-cases/place-order.use-case.js';
import { checkoutRoute } from './orders.openapi.js';

export type OrderRoutesDeps = { placeOrder: Pick<PlaceOrderUseCase, 'execute'> };

const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

export function registerOrderRoutes(app: OpenAPIHono, { placeOrder }: OrderRoutesDeps): void {
  app.openapi(
    checkoutRoute,
    async (c) => {
      const { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey } = c.req.valid('header');
      const { items } = c.req.valid('json');
      const { order, replayed } = await placeOrder.execute({ idempotencyKey, items });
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
}
