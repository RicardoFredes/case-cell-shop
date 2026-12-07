import type { OpenAPIHono } from '@hono/zod-openapi';
import type { SyncProductsUseCase } from '@/modules/inventory/use-cases/sync-products.use-case.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import { runProductSyncRoute } from './inventory.openapi.js';

export type InventoryDevtoolsRoutesDeps = { syncProducts: Pick<SyncProductsUseCase, 'runOnce'> };

/** Development tools for the stock mirror; the app registers them only outside production. */
export function registerInventoryDevtoolsRoutes(
  app: OpenAPIHono,
  { syncProducts }: InventoryDevtoolsRoutesDeps,
): void {
  app.openapi(runProductSyncRoute, async (c) => HttpResponse.ok(c, await syncProducts.runOnce()));
}
