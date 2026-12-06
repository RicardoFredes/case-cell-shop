import { describe, expect, it } from 'vitest';
import { CATALOG_SEED } from './catalog.seed.js';
import type { ErpProduct, ErpProductImage } from './erp.service.js';
import { FakeErpService } from './fake-erp.service.js';

const FIXED_NOW = '2026-12-06T12:00:00.000Z';
const first = CATALOG_SEED[0] as ErpProduct;
const second = CATALOG_SEED[1] as ErpProduct;

type SutTypes = { sut: FakeErpService };

const makeSut = (products: readonly ErpProduct[] = CATALOG_SEED): SutTypes => ({
  sut: new FakeErpService(products, { now: () => new Date(FIXED_NOW) }),
});

const makeErpProduct = (overrides: Partial<ErpProduct> = {}): ErpProduct => ({
  id: 'p1',
  name: 'Carregador Teste',
  category: 'charger',
  attributes: { powerWatts: '20' },
  priceCents: 1990,
  updatedAt: '2026-01-01T00:00:00.000Z',
  sku: 'CHG-20W',
  description: 'Carregador de teste',
  brand: 'CaseCell',
  images: [{ url: 'https://images.casecellshop.example/products/p1/1.webp', alt: 'Carregador' }],
  compareAtPriceCents: null,
  ...overrides,
});

describe('FakeErpService', () => {
  it('rejects when the signal is already aborted', async () => {
    // Arrange
    const { sut } = makeSut();
    const signal = AbortSignal.abort(new Error('cancelado'));

    // Act
    const list = sut.listProducts({ page: 1, limit: 10 }, { signal });
    const byIds = sut.getProductsByIds(['x'], { signal });

    // Assert
    await expect(list).rejects.toThrow('cancelado');
    await expect(byIds).rejects.toThrow('cancelado');
  });

  it('returns an empty page past the end', async () => {
    // Arrange
    const { sut } = makeSut();

    // Act
    const page = await sut.listProducts({ page: 99, limit: 10 });

    // Assert
    expect(page).toEqual({ items: [], totalItems: CATALOG_SEED.length });
  });

  it('returns the requested products in order and ignores unknown ids', async () => {
    // Arrange
    const { sut } = makeSut();
    const [a, b] = [CATALOG_SEED[3], CATALOG_SEED[0]] as [ErpProduct, ErpProduct];

    // Act
    const products = await sut.getProductsByIds([a.id, 'nao-existe', b.id]);

    // Assert
    expect(products).toEqual([a, b]);
  });

  it('returns copies so callers cannot change the internal catalog', async () => {
    // Arrange
    const { sut } = makeSut();
    const [product] = (await sut.getProductsByIds([first.id])) as [ErpProduct];

    // Act
    product.priceCents = 1;
    product.attributes.material = 'alterado';

    // Assert
    const [again] = await sut.getProductsByIds([first.id]);
    expect(again).toEqual(first);
  });

  it('returns copies of images so callers cannot change the internal catalog', async () => {
    // Arrange
    const { sut } = makeSut();
    const [product] = (await sut.getProductsByIds([first.id])) as [ErpProduct];
    const [image] = product.images as [ErpProductImage];

    // Act
    image.alt = 'alterado';
    product.images.push({ url: 'https://images.casecellshop.example/x.webp', alt: 'intrusa' });

    // Assert
    const [again] = await sut.getProductsByIds([first.id]);
    expect(again?.images).toEqual(first.images);
  });

  it('uses a custom catalog injected through the constructor', async () => {
    // Arrange
    const custom = makeErpProduct();
    const { sut } = makeSut([custom]);

    // Act
    const page = await sut.listProducts({ page: 1, limit: 20 });

    // Assert
    expect(page).toEqual({ items: [custom], totalItems: 1 });
  });

  it('paginates the seed catalog with a stable totalItems', async () => {
    // Arrange
    const { sut } = makeSut();

    // Act
    const firstPage = await sut.listProducts({ page: 1, limit: 10 });
    const secondPage = await sut.listProducts({ page: 2, limit: 10 });

    // Assert
    expect(firstPage.totalItems).toBe(CATALOG_SEED.length);
    expect(secondPage.totalItems).toBe(CATALOG_SEED.length);
    expect(firstPage.items.map((p) => p.id)).toEqual(CATALOG_SEED.slice(0, 10).map((p) => p.id));
    expect(secondPage.items.map((p) => p.id)).toEqual(CATALOG_SEED.slice(10, 20).map((p) => p.id));
  });

  describe('updateProduct', () => {
    it('rejects an unknown id', () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const update = () => sut.updateProduct('nao-existe', { priceCents: 1 });

      // Assert
      expect(update).toThrow('nao-existe');
    });

    it('does not let the returned product change the catalog', async () => {
      // Arrange
      const { sut } = makeSut();
      const updated = sut.updateProduct(first.id, { priceCents: 999 });

      // Act
      updated.priceCents = 1;

      // Assert
      const [again] = await sut.getProductsByIds([first.id]);
      expect(again?.priceCents).toBe(999);
    });

    it('stamps updatedAt with the injected clock and keeps the id', () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const updated = sut.updateProduct(first.id, { name: 'Novo nome', attributes: { material: 'Couro' } });

      // Assert
      expect(updated).toEqual({
        ...first,
        name: 'Novo nome',
        attributes: { material: 'Couro' },
        updatedAt: FIXED_NOW,
      });
    });

    it('changes the price seen by listProducts and getProductsByIds', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      sut.updateProduct(second.id, { priceCents: 12345 });

      // Assert
      const [byId] = await sut.getProductsByIds([second.id]);
      const { items } = await sut.listProducts({ page: 1, limit: 2 });
      expect(byId?.priceCents).toBe(12345);
      expect(items.map((p) => p.id)).toEqual([first.id, second.id]);
      expect(items[1]?.priceCents).toBe(12345);
    });
  });
});
