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

const ProductImageSchema = z
  .object({
    url: z
      .url()
      .openapi({ example: 'https://images.casecellshop.example/products/case-iphone-15-silicone/1.webp' }),
    alt: z
      .string()
      .openapi({ description: 'Texto alternativo', example: 'Capinha de Silicone iPhone 15, vista frontal' }),
  })
  .openapi('ProductImage');

export const ProductSchema = z
  .object({
    id: z.string().openapi({ example: 'case-iphone-15-silicone' }),
    sku: z.string().openapi({ description: 'Código comercial do ERP', example: 'CCS-IP15-SIL' }),
    name: z.string().openapi({ example: 'Capinha de Silicone iPhone 15' }),
    description: z.string().openapi({
      example: 'Silicone macio com toque aveludado e interior em microfibra que protege contra riscos.',
    }),
    brand: z.string().openapi({ example: 'CaseCell' }),
    category: z.string().openapi({ description: 'Tipo do produto', example: 'phone-case' }),
    attributes: z.record(z.string(), z.string()).openapi({
      description: 'Características da categoria',
      example: { deviceModel: 'iPhone 15', material: 'Silicone', color: 'Azul' },
    }),
    images: z.array(ProductImageSchema).openapi({
      description: 'Na ordem do ERP; a primeira é a principal. Vazia quando o produto não tem foto',
    }),
    priceCents: z
      .number()
      .int()
      .openapi({ description: 'Preço de venda em centavos (fonte: ERP)', example: 5990 }),
    compareAtPriceCents: z.number().int().nullable().openapi({
      description: 'Preço "de" em centavos, só quando há promoção (maior que priceCents); senão null',
      example: 7990,
    }),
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
