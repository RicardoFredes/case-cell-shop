import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import { HttpResponse } from '../../../shared/http/helpers/response.helper.js';
import {
  createPaginatedResponseSchema,
  PaginationQuerySchema,
} from '../../../shared/http/schemas/envelope.schema.js';
import {
  PROBLEM_CONTENT_TYPE,
  ProblemDetailsSchema,
} from '../../../shared/http/schemas/problem-details.schema.js';
import type { ListProductsUseCase } from '../use-cases/list-products.use-case.js';

export const ProductSchema = z
  .object({
    id: z.string().openapi({ example: 'case-iphone-15-silicone' }),
    name: z.string().openapi({ example: 'Capinha de Silicone iPhone 15' }),
    category: z.string().openapi({ description: 'Tipo do produto', example: 'phone-case' }),
    attributes: z.record(z.string(), z.string()).openapi({
      description: 'Características da categoria',
      example: { deviceModel: 'iPhone 15', material: 'Silicone' },
    }),
    priceCents: z.number().int().openapi({ description: 'Preço em centavos (fonte: ERP)', example: 5990 }),
    currency: z.literal('BRL'),
    availableQuantity: z.number().int().openapi({
      description: 'Disponibilidade no momento da leitura (fonte: estoque da loja)',
      example: 50,
    }),
    inStock: z.boolean().openapi({ example: true }),
  })
  .openapi('Product');

const problemResponse = (description: string) => ({
  description,
  content: { [PROBLEM_CONTENT_TYPE]: { schema: ProblemDetailsSchema } },
});

const listProductsRoute = createRoute({
  method: 'get',
  path: '/products',
  tags: ['products'],
  summary: 'Vitrine: catálogo e preço do ERP com a disponibilidade da loja',
  request: { query: PaginationQuerySchema },
  responses: {
    200: {
      description: 'Página da vitrine',
      content: { 'application/json': { schema: createPaginatedResponseSchema(ProductSchema) } },
    },
    422: problemResponse('Parâmetros de paginação inválidos'),
    503: {
      ...problemResponse('ERP indisponível ou sem resposta no prazo (`CATALOG_UNAVAILABLE`)'),
      headers: {
        'Retry-After': { description: 'Segundos até tentar de novo', schema: { type: 'integer' as const } },
      },
    },
  },
});

export type ProductRoutesDeps = { listProducts: Pick<ListProductsUseCase, 'execute'> };

/** `GET /products`. Rota fina: valida, chama o caso de uso e responde no envelope paginado. */
export function registerProductRoutes(app: OpenAPIHono, { listProducts }: ProductRoutesDeps): void {
  app.openapi(listProductsRoute, async (c) => {
    const { page, limit } = c.req.valid('query');
    const { items, totalItems } = await listProducts.execute({ page, limit });
    return HttpResponse.paginated(c, { items, page, limit, totalItems });
  });
}
