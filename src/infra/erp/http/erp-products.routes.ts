import type { OpenAPIHono } from '@hono/zod-openapi';
import { NotFoundError } from '@/shared/errors/index.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import type { FakeErpService } from '../fake-erp.service.js';
import { patchErpProductRoute } from './erp-products.openapi.js';

export type ErpProductsRoutesDeps = { products: Pick<FakeErpService, 'getProductsByIds' | 'updateProduct'> };

/** Changes made by hand in the simulated ERP; the app registers it only outside production. */
export function registerErpProductsRoutes(app: OpenAPIHono, { products }: ErpProductsRoutesDeps): void {
  app.openapi(patchErpProductRoute, async (c) => {
    const { productId } = c.req.valid('param');
    const [existing] = await products.getProductsByIds([productId]);
    if (!existing) {
      throw new NotFoundError(`Produto "${productId}" não existe no ERP`, { code: 'ERP_PRODUCT_NOT_FOUND' });
    }
    const { id, priceCents, stockOnHand, updatedAt } = products.updateProduct(productId, c.req.valid('json'));
    return HttpResponse.ok(c, { id, priceCents, stockOnHand, updatedAt });
  });
}
