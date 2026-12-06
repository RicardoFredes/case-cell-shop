import type { OpenAPIHono } from '@hono/zod-openapi';
import { HttpResponse } from '../../../shared/http/helpers/response.helper.js';
import type { ListProductsUseCase } from '../use-cases/list-products.use-case.js';
import { listProductsRoute } from './products.openapi.js';

export type ProductRoutesDeps = { listProducts: Pick<ListProductsUseCase, 'execute'> };

export function registerProductRoutes(app: OpenAPIHono, { listProducts }: ProductRoutesDeps): void {
  app.openapi(listProductsRoute, async (c) => {
    const { page, limit } = c.req.valid('query');
    const { items, totalItems } = await listProducts.execute({ page, limit });
    return HttpResponse.paginated(c, { items, page, limit, totalItems });
  });
}
