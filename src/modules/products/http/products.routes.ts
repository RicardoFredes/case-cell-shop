import type { OpenAPIHono } from '@hono/zod-openapi';
import type { ListProductsUseCase } from '@/modules/products/use-cases/list-products.use-case.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import { catalogCacheHeaders } from './catalog-cache.headers.js';
import { listProductsRoute } from './products.openapi.js';

export type ProductRoutesDeps = { listProducts: Pick<ListProductsUseCase, 'execute'> };

export function registerProductRoutes(app: OpenAPIHono, { listProducts }: ProductRoutesDeps): void {
  app.openapi(listProductsRoute, async (c) => {
    const { page, limit } = c.req.valid('query');
    const { items, totalItems, cache, timings } = await listProducts.execute({ page, limit });
    for (const [name, value] of Object.entries(catalogCacheHeaders({ cache, timings })))
      c.header(name, value);
    const meta = { cache: { stale: cache.stale, ageSeconds: Math.floor(cache.ageMs / 1000) } };
    return HttpResponse.paginated(c, { items, page, limit, totalItems }, meta);
  });
}
