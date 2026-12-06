import { z } from 'zod';

// Contrato HTTP do recurso produto (como sai na vitrine), separado da operação que o devolve.

const ProductImageSchema = z
  .object({
    url: z
      .url()
      .meta({ example: 'https://images.casecellshop.example/products/case-iphone-15-silicone/1.webp' }),
    alt: z
      .string()
      .meta({ description: 'Texto alternativo', example: 'Capinha de Silicone iPhone 15, vista frontal' }),
  })
  .meta({ id: 'ProductImage' });

export const ProductSchema = z
  .object({
    id: z.string().meta({ example: 'case-iphone-15-silicone' }),
    sku: z.string().meta({ description: 'Código comercial do ERP', example: 'CCS-IP15-SIL' }),
    name: z.string().meta({ example: 'Capinha de Silicone iPhone 15' }),
    description: z.string().meta({
      example: 'Silicone macio com toque aveludado e interior em microfibra que protege contra riscos.',
    }),
    brand: z.string().meta({ example: 'CaseCell' }),
    category: z.string().meta({ description: 'Tipo do produto', example: 'phone-case' }),
    attributes: z.record(z.string(), z.string()).meta({
      description: 'Características da categoria',
      example: { deviceModel: 'iPhone 15', material: 'Silicone', color: 'Azul' },
    }),
    images: z.array(ProductImageSchema).meta({
      description: 'Na ordem do ERP; a primeira é a principal. Vazia quando o produto não tem foto',
    }),
    priceCents: z
      .number()
      .int()
      .meta({ description: 'Preço de venda em centavos (fonte: ERP)', example: 5990 }),
    compareAtPriceCents: z.number().int().nullable().meta({
      description: 'Preço "de" em centavos, só quando há promoção (maior que priceCents); senão null',
      example: 7990,
    }),
    currency: z.literal('BRL'),
    availableQuantity: z.number().int().meta({
      description: 'Disponibilidade no momento da leitura (fonte: estoque da loja)',
      example: 50,
    }),
    inStock: z.boolean().meta({ example: true }),
  })
  .meta({ id: 'Product' });
