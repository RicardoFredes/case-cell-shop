import { describe, expect, it } from 'vitest';
import { CATALOG_SEED } from './catalog.seed.js';

describe('CATALOG_SEED', () => {
  it('has unique ids and positive integer prices in cents', () => {
    const ids = CATALOG_SEED.map((p) => p.id);

    expect(CATALOG_SEED.length).toBe(30);
    expect(new Set(ids).size).toBe(ids.length);
    for (const product of CATALOG_SEED) {
      expect(Number.isInteger(product.priceCents)).toBe(true);
      expect(product.priceCents).toBeGreaterThan(0);
    }
  });

  it('keeps every case-specific field inside category and attributes', () => {
    for (const product of CATALOG_SEED) {
      expect(Object.keys(product).sort()).toEqual([
        'attributes',
        'category',
        'id',
        'name',
        'priceCents',
        'updatedAt',
      ]);
      expect(product.category).toBe('phone-case');
      expect(Object.values(product.attributes).every((value) => typeof value === 'string')).toBe(true);
      expect(product.attributes).toHaveProperty('deviceModel');
      expect(product.attributes).toHaveProperty('material');
    }
  });
});
