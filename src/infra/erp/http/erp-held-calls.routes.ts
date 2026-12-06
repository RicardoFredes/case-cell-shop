import type { OpenAPIHono } from '@hono/zod-openapi';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import type { ErpHeldCalls } from '../erp-held-calls.js';
import { listHeldCallsRoute, releaseHeldCallRoute } from './erp-held-calls.openapi.js';

export type ErpHeldCallsRoutesDeps = { heldCalls: ErpHeldCalls };

/** Manual outcome of the calls the simulated ERP is holding; the app registers it only outside production. */
export function registerErpHeldCallsRoutes(app: OpenAPIHono, { heldCalls }: ErpHeldCallsRoutesDeps): void {
  app.openapi(listHeldCallsRoute, (c) => HttpResponse.ok(c, { items: heldCalls.list() }));

  app.openapi(releaseHeldCallRoute, async (c) => {
    const { callId } = c.req.valid('param');
    const { outcome } = c.req.valid('json');
    return HttpResponse.ok(c, { call: await heldCalls.release(callId, outcome), outcome });
  });
}
