import type { OpenAPIHono } from '@hono/zod-openapi';
import type { ListProductsUseCase } from '@/modules/products/use-cases/list-products.use-case.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import { listProductsRoute } from './products.openapi.js';

export type ProductRoutesDeps = { listProducts: Pick<ListProductsUseCase, 'execute'> };

export function registerProductRoutes(app: OpenAPIHono, { listProducts }: ProductRoutesDeps): void {
  app.openapi(listProductsRoute, async (c) => {
    const { page, limit } = c.req.valid('query');
    const { items, totalItems, cache } = await listProducts.execute({ page, limit });
    c.header('Age', String(cache.ageSeconds));
    return HttpResponse.paginated(c, { items, page, limit, totalItems }, { cache });
  });
}
