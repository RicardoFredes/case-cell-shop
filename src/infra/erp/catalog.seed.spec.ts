import { describe, expect, it } from 'vitest';
import { CATALOG_SEED } from './catalog.seed.js';

const CONTRACT_KEYS = ['attributes', 'category', 'id', 'name', 'priceCents', 'updatedAt'];

describe('CATALOG_SEED', () => {
  it('has unique ids and positive integer prices in cents', () => {
    // Arrange
    const ids = CATALOG_SEED.map((p) => p.id);

    // Act
    const invalidPrices = CATALOG_SEED.filter((p) => !Number.isInteger(p.priceCents) || p.priceCents <= 0);

    // Assert
    expect(CATALOG_SEED.length).toBe(30);
    expect(new Set(ids).size).toBe(ids.length);
    expect(invalidPrices).toEqual([]);
  });

  it('keeps every case-specific field inside category and attributes', () => {
    // Act
    const outOfContract = CATALOG_SEED.filter(
      (p) =>
        Object.keys(p).sort().join() !== CONTRACT_KEYS.join() ||
        p.category !== 'phone-case' ||
        !Object.values(p.attributes).every((value) => typeof value === 'string') ||
        !('deviceModel' in p.attributes) ||
        !('material' in p.attributes),
    );

    // Assert
    expect(outOfContract).toEqual([]);
  });
});
