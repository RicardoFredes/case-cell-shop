import { makeErpProduct } from '@test/helpers/erp-product.js';
import { describe, expect, it } from 'vitest';
import { buildStockSeed } from './stock.seed.js';

describe('buildStockSeed', () => {
  it('leaves the no-stock-row scenario without an entry', () => {
    // Arrange
    const products = [makeErpProduct({ id: 'produto_sem_linha_estoque' }), makeErpProduct({ id: 'case-a' })];

    // Act
    const entries = buildStockSeed(products);

    // Assert
    expect(entries.map((entry) => entry.productId)).toEqual(['case-a']);
  });

  it('copies stock, price and updatedAt from the ERP product', () => {
    // Arrange
    const product = makeErpProduct({
      id: 'case-a',
      stockOnHand: 7,
      priceCents: 5990,
      updatedAt: '2026-12-02T00:00:00.000Z',
    });

    // Act
    const entries = buildStockSeed([product]);

    // Assert
    expect(entries).toEqual([
      { productId: 'case-a', onHand: 7, unitPriceCents: 5990, erpUpdatedAt: '2026-12-02T00:00:00.000Z' },
    ]);
  });
});
