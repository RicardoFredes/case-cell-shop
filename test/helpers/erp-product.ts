import type { ErpProduct } from '@/infra/erp/index.js';

/**
 * Valid ERP product for tests; each test changes only the field that matters to it. The only place to
 * update when the `ErpProduct` contract changes (the typecheck points here).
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
  stockOnHand: 50,
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});
