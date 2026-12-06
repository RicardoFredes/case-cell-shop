import { CATALOG_SEED, type ErpProduct, type ErpService } from '../../src/infra/erp/index.js';

/** ERP seed product by position; fails early if the seed shrinks. */
export const seedProduct = (index: number): ErpProduct => {
  const product = CATALOG_SEED[index];
  if (!product) throw new Error(`CATALOG_SEED não tem o produto ${index}`);
  return product;
};

/**
 * Contract double for failures the FakeErpService does not simulate. Each test passes only the method it
 * exercises; the others answer empty.
 */
export const makeErpDouble = (overrides: Partial<ErpService> = {}): ErpService => ({
  listProducts: async () => ({ items: [], totalItems: 0 }),
  getProductsByIds: async () => [],
  ...overrides,
});
