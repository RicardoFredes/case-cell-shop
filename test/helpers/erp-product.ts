import type { ErpProduct } from '../../src/infra/erp/index.js';

/**
 * Produto do ERP válido para testes; cada teste muda só o campo que importa para ele. Único lugar a
 * ajustar quando o contrato `ErpProduct` mudar (o typecheck aponta aqui).
 */
export const makeErpProduct = (overrides: Partial<ErpProduct> = {}): ErpProduct => ({
  id: 'a',
  sku: 'CCS-IP15-SIL',
  name: 'Capinha de Silicone iPhone 15',
  description: 'Capinha de silicone macio para iPhone 15.',
  brand: 'CaseCell',
  category: 'phone-case',
  attributes: { deviceModel: 'iPhone 15', material: 'Silicone' },
  images: [
    { url: 'https://images.casecellshop.example/products/a/1.webp', alt: 'Frente da capinha' },
    { url: 'https://images.casecellshop.example/products/a/2.webp', alt: 'Verso da capinha' },
  ],
  priceCents: 4990,
  compareAtPriceCents: null,
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});
