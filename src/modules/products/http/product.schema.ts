import { z } from '@hono/zod-openapi';

// Contrato HTTP do recurso produto (como sai na vitrine), separado da operação que o devolve.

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
