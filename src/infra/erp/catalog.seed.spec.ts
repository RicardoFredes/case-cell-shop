import { describe, expect, it } from 'vitest';
import { CATALOG_SEED } from './catalog.seed.js';

const CONTRACT_KEYS = [
  'attributes',
  'brand',
  'category',
  'compareAtPriceCents',
  'description',
  'id',
  'images',
  'name',
  'priceCents',
  'sku',
  'stockOnHand',
  'updatedAt',
];

describe('CATALOG_SEED', () => {
  it('keeps the stable ids the store stock mirrors', () => {
    // Act
    const ids = CATALOG_SEED.map((p) => p.id);

    // Assert
    expect(ids).toHaveLength(38);
    expect(ids[0]).toBe('produto_sem_estoque');
    expect(ids[8]).toBe('case-iphone-15-silicone');
    expect(ids.at(-1)).toBe('case-moto-g84-carteira');
  });

  it('opens the catalog with one product per test scenario', () => {
    // Act
    const scenarios = CATALOG_SEED.slice(0, 8);

    // Assert
    expect(scenarios.map((p) => p.id)).toEqual([
      'produto_sem_estoque',
      'produto_uma_unidade',
      'produto_estoque_baixo',
      'produto_estoque_alto',
      'produto_sem_linha_estoque',
      'produto_em_promocao',
      'produto_sem_imagem',
      'produto_uma_imagem',
    ]);
  });

  it.each([
    ['produto_em_promocao', { compareAtPriceCents: 6990, imageCount: 3 }],
    ['produto_sem_imagem', { compareAtPriceCents: null, imageCount: 0 }],
    ['produto_uma_imagem', { compareAtPriceCents: null, imageCount: 1 }],
    ['produto_sem_estoque', { compareAtPriceCents: null, imageCount: 3 }],
  ])('gives %s its scenario price and images', (id, expected) => {
    // Act
    const product = CATALOG_SEED.find((p) => p.id === id);

    // Assert
    expect(product).toMatchObject({ priceCents: 4990, compareAtPriceCents: expected.compareAtPriceCents });
    expect(product?.images).toHaveLength(expected.imageCount);
  });

  it('has unique skus', () => {
    // Act
    const skus = CATALOG_SEED.map((p) => p.sku);

    // Assert
    expect(new Set(skus).size).toBe(skus.length);
  });

  it('points every image to https on the reserved example domain, with a non-empty alt', () => {
    // Act
    const invalid = CATALOG_SEED.flatMap((p) => p.images).filter(
      (image) => !image.url.startsWith('https://images.casecellshop.example/') || image.alt.trim() === '',
    );

    // Assert
    expect(invalid).toEqual([]);
  });

  it('only sets compareAtPriceCents above the sale price', () => {
    // Act
    const invalid = CATALOG_SEED.filter(
      (p) => p.compareAtPriceCents !== null && p.compareAtPriceCents <= p.priceCents,
    );

    // Assert
    expect(invalid).toEqual([]);
  });

  it('keeps color among the attributes', () => {
    // Act
    const withoutColor = CATALOG_SEED.filter((p) => !('color' in p.attributes));

    // Assert
    expect(withoutColor).toEqual([]);
  });

  it('has unique ids and positive integer prices in cents', () => {
    // Arrange
    const ids = CATALOG_SEED.map((p) => p.id);

    // Act
    const invalidPrices = CATALOG_SEED.filter((p) => !Number.isInteger(p.priceCents) || p.priceCents <= 0);

    // Assert
    expect(CATALOG_SEED.length).toBe(38);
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
