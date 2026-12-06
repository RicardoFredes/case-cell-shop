import { describe, expect, it } from 'vitest';
import { CATALOG_SEED, type ErpProduct, FakeErpService } from '../../src/infra/erp/index.js';

describe('FakeErpService', () => {
  it('paginates the seed catalog with a stable totalItems', async () => {
    const erp = new FakeErpService();

    const first = await erp.listProducts({ page: 1, limit: 10 });
    const second = await erp.listProducts({ page: 2, limit: 10 });

    expect(first.totalItems).toBe(CATALOG_SEED.length);
    expect(second.totalItems).toBe(CATALOG_SEED.length);
    expect(first.items.map((p) => p.id)).toEqual(CATALOG_SEED.slice(0, 10).map((p) => p.id));
    expect(second.items.map((p) => p.id)).toEqual(CATALOG_SEED.slice(10, 20).map((p) => p.id));
  });

  it('returns an empty page past the end', async () => {
    const erp = new FakeErpService();

    const page = await erp.listProducts({ page: 99, limit: 10 });

    expect(page).toEqual({ items: [], totalItems: CATALOG_SEED.length });
  });

  it('returns the requested products in order and ignores unknown ids', async () => {
    const erp = new FakeErpService();
    const [a, b] = [CATALOG_SEED[3], CATALOG_SEED[0]] as [ErpProduct, ErpProduct];

    const products = await erp.getProductsByIds([a.id, 'nao-existe', b.id]);

    expect(products).toEqual([a, b]);
  });

  it('returns copies so callers cannot change the internal catalog', async () => {
    const erp = new FakeErpService();
    const id = (CATALOG_SEED[0] as ErpProduct).id;

    const [product] = await erp.getProductsByIds([id]);
    if (product) {
      product.priceCents = 1;
      product.attributes.material = 'alterado';
    }

    const [again] = await erp.getProductsByIds([id]);
    expect(again).toEqual(CATALOG_SEED[0]);
  });

  it('uses a custom catalog injected through the constructor', async () => {
    const custom: ErpProduct = {
      id: 'p1',
      name: 'Carregador Teste',
      category: 'charger',
      attributes: { powerWatts: '20' },
      priceCents: 1990,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const erp = new FakeErpService([custom]);

    expect(await erp.listProducts({ page: 1, limit: 20 })).toEqual({ items: [custom], totalItems: 1 });
  });

  it('rejects when the signal is already aborted', async () => {
    const erp = new FakeErpService();
    const signal = AbortSignal.abort(new Error('cancelado'));

    await expect(erp.listProducts({ page: 1, limit: 10 }, { signal })).rejects.toThrow('cancelado');
    await expect(erp.getProductsByIds(['x'], { signal })).rejects.toThrow('cancelado');
  });
});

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
