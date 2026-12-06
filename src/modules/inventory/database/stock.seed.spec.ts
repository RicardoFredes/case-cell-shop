import { describe, expect, it } from 'vitest';
import { buildStockSeed } from './stock.seed.js';

describe('buildStockSeed', () => {
  it('leaves the no-stock-row scenario without an entry', () => {
    // Act
    const entries = buildStockSeed([{ id: 'produto_sem_linha_estoque' }, { id: 'case-a' }]);

    // Assert
    expect(entries.map((entry) => entry.productId)).toEqual(['case-a']);
  });

  it.each([
    ['produto_sem_estoque', 0],
    ['produto_uma_unidade', 1],
    ['produto_estoque_baixo', 3],
    ['produto_estoque_alto', 1000],
    ['case-iphone-15-silicone', 50],
  ])('stocks %s with %i units', (id, available) => {
    // Act
    const entries = buildStockSeed([{ id }]);

    // Assert
    expect(entries).toEqual([{ productId: id, available }]);
  });
});
