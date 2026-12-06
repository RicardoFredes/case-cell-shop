import { makeErpProduct } from '@test/helpers/erp-product.js';
import { describe, expect, it } from 'vitest';
import { CATALOG_SEED } from './catalog.seed.js';
import type { ErpInvoiceRequest, ErpProduct, ErpProductImage } from './erp.service.js';
import { ErpInvoiceRejectedError } from './errors.js';
import { FakeErpService } from './fake-erp.service.js';

const FIXED_NOW = '2026-12-06T12:00:00.000Z';
const first = CATALOG_SEED[0] as ErpProduct;
const second = CATALOG_SEED[1] as ErpProduct;

type SutTypes = { sut: FakeErpService };

const makeSut = (products: readonly ErpProduct[] = CATALOG_SEED): SutTypes => ({
  sut: new FakeErpService(products, { now: () => new Date(FIXED_NOW) }),
});

const makeInvoiceRequest = (overrides: Partial<ErpInvoiceRequest> = {}): ErpInvoiceRequest => ({
  orderId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  items: [
    { productId: first.id, quantity: 2, unitPriceCents: 1000 },
    { productId: second.id, quantity: 1, unitPriceCents: 500 },
  ],
  totalCents: 2500,
  currency: 'BRL',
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

    const invoice = sut.createInvoice(makeInvoiceRequest(), { signal });
    const lookup = sut.findInvoiceByOrderId('x', { signal });

    // Assert
    await expect(list).rejects.toThrow('cancelado');
    await expect(byIds).rejects.toThrow('cancelado');
    await expect(invoice).rejects.toThrow('cancelado');
    await expect(lookup).rejects.toThrow('cancelado');
    expect(sut.issuedInvoices()).toEqual([]);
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
    const custom = makeErpProduct({
      id: 'p1',
      name: 'Carregador Teste',
      category: 'charger',
      attributes: { powerWatts: '20' },
    });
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
  describe('createInvoice', () => {
    it.each([
      ['no items', { items: [], totalCents: 0 }, 'pedido sem itens'],
      [
        'an unknown product',
        { items: [{ productId: 'nao-existe', quantity: 1, unitPriceCents: 100 }], totalCents: 100 },
        'nao-existe',
      ],
      ['a total that does not match the items', { totalCents: 2499 }, 'difere da soma'],
    ])('rejects an order with %s and issues nothing', async (_, overrides, message) => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const invoice = sut.createInvoice(makeInvoiceRequest(overrides));

      // Assert
      await expect(invoice).rejects.toThrow(ErpInvoiceRejectedError);
      await expect(invoice).rejects.toMatchObject({ erpMessage: expect.stringContaining(message) });
      expect(sut.issuedInvoices()).toEqual([]);
    });

    it('issues a second invoice for the same orderId: the ERP does not deduplicate', async () => {
      // Arrange
      const { sut } = makeSut();
      const request = makeInvoiceRequest();

      // Act
      const firstInvoice = await sut.createInvoice(request);
      const secondInvoice = await sut.createInvoice(request);

      // Assert
      expect(firstInvoice.invoiceId).not.toBe(secondInvoice.invoiceId);
      expect(sut.issuedInvoices()).toHaveLength(2);
    });

    it('returns a new invoice id and records the invoice with its request', async () => {
      // Arrange
      const { sut } = makeSut();
      const request = makeInvoiceRequest();

      // Act
      const invoice = await sut.createInvoice(request);

      // Assert
      expect(invoice).toEqual({ invoiceId: expect.any(String) });
      expect(sut.issuedInvoices()).toEqual([{ invoiceId: invoice.invoiceId, request }]);
    });
  });

  describe('findInvoiceByOrderId', () => {
    it('returns null when the order has no invoice', async () => {
      // Arrange
      const { sut } = makeSut();
      await sut.createInvoice(makeInvoiceRequest({ orderId: 'outro-pedido' }));

      // Act
      const invoice = await sut.findInvoiceByOrderId(makeInvoiceRequest().orderId);

      // Assert
      expect(invoice).toBeNull();
    });

    it('returns the first invoice issued when the order has two', async () => {
      // Arrange
      const { sut } = makeSut();
      const request = makeInvoiceRequest();
      const firstInvoice = await sut.createInvoice(request);
      await sut.createInvoice(request);

      // Act
      const invoice = await sut.findInvoiceByOrderId(request.orderId);

      // Assert
      expect(invoice).toEqual(firstInvoice);
    });
  });
});
