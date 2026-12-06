import { describe, expect, it } from 'vitest';
import { CATALOG_SEED } from './catalog.seed.js';
import type { ErpProduct } from './erp.service.js';
import { FakeErpService } from './fake-erp.service.js';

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

  describe('updateProduct', () => {
    const fixedNow = () => new Date('2026-12-06T12:00:00.000Z');
    const first = CATALOG_SEED[0] as ErpProduct;
    const second = CATALOG_SEED[1] as ErpProduct;

    it('changes the price seen by listProducts and getProductsByIds', async () => {
      const erp = new FakeErpService(CATALOG_SEED, { now: fixedNow });

      erp.updateProduct(second.id, { priceCents: 12345 });

      const [byId] = await erp.getProductsByIds([second.id]);
      const { items } = await erp.listProducts({ page: 1, limit: 2 });
      expect(byId?.priceCents).toBe(12345);
      expect(items.map((p) => p.id)).toEqual([first.id, second.id]);
      expect(items[1]?.priceCents).toBe(12345);
    });

    it('stamps updatedAt with the injected clock and keeps the id', () => {
      const erp = new FakeErpService(CATALOG_SEED, { now: fixedNow });

      const updated = erp.updateProduct(first.id, { name: 'Novo nome', attributes: { material: 'Couro' } });

      expect(updated).toEqual({
        ...first,
        name: 'Novo nome',
        attributes: { material: 'Couro' },
        updatedAt: '2026-12-06T12:00:00.000Z',
      });
    });

    it('rejects an unknown id', () => {
      const erp = new FakeErpService();

      expect(() => erp.updateProduct('nao-existe', { priceCents: 1 })).toThrow('nao-existe');
    });

    it('does not let the returned product change the catalog', async () => {
      const erp = new FakeErpService();

      const updated = erp.updateProduct(first.id, { priceCents: 999 });
      updated.priceCents = 1;

      const [again] = await erp.getProductsByIds([first.id]);
      expect(again?.priceCents).toBe(999);
    });
  });
});
