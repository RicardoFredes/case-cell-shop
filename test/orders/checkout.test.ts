import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/infra/database/client.js';
import { CATALOG_SEED, type ErpService, FakeErpService } from '../../src/infra/erp/index.js';
import { productStock, seedStock } from '../../src/modules/inventory/index.js';
import { createTestApp } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/database.js';

/** Produto da seed do ERP pela posição; falha cedo se a seed encolher. */
const seedProduct = (index: number) => {
  const product = CATALOG_SEED[index];
  if (!product) throw new Error(`CATALOG_SEED não tem o produto ${index}`);
  return product;
};

const IN_STOCK = seedProduct(0);
const SOLD_OUT = seedProduct(1);
const ERP_TIMEOUT_MS = 30;

type CheckoutItem = { productId: string; quantity: number; expectedUnitPriceCents: number };
type CheckoutBody = {
  data: { orderId: string; status: string; totalCents: number; currency: string };
  meta: { requestId: string };
};

// Pedido padrão: 2 unidades do produto com estoque, ao preço atual do ERP.
const makeCheckoutItem = (overrides: Partial<CheckoutItem> = {}): CheckoutItem => ({
  productId: IN_STOCK.id,
  quantity: 2,
  expectedUnitPriceCents: IN_STOCK.priceCents,
  ...overrides,
});

/** Dublê do contrato para falhas que o FakeErpService ainda não simula (passo 16). */
const makeErpDouble = (getProductsByIds: ErpService['getProductsByIds']): ErpService => ({
  listProducts: async () => ({ items: [], totalItems: 0 }),
  getProductsByIds,
});

describe('POST /checkout', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [
      { productId: IN_STOCK.id, available: 5 },
      { productId: SOLD_OUT.id, available: 0 },
    ]);
  });
  afterEach(() => database.close());

  const makeSut = (overrides: { erp?: ErpService } = {}) =>
    createTestApp({ database, erpPricingTimeoutMs: ERP_TIMEOUT_MS, ...overrides });

  const postCheckout = (app: ReturnType<typeof makeSut>['app'], body: unknown) =>
    app.request('/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: productStock.available })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  describe('invalid input', () => {
    it.each([
      ['no items', { items: [] }, 'items'],
      [
        'more than 100 items',
        { items: Array.from({ length: 101 }, (_, i) => makeCheckoutItem({ productId: `p${i}` })) },
        'items',
      ],
      ['quantity 0', { items: [makeCheckoutItem({ quantity: 0 })] }, 'items.0.quantity'],
      ['fractional quantity', { items: [makeCheckoutItem({ quantity: 1.5 })] }, 'items.0.quantity'],
      [
        'negative expected price',
        { items: [makeCheckoutItem({ expectedUnitPriceCents: -1 })] },
        'items.0.expectedUnitPriceCents',
      ],
      [
        'missing expected price',
        { items: [{ productId: IN_STOCK.id, quantity: 1 }] },
        'items.0.expectedUnitPriceCents',
      ],
      ['repeated productId', { items: [makeCheckoutItem(), makeCheckoutItem()] }, 'items.1.productId'],
    ])('returns 422 for %s, without calling the ERP or touching the stock', async (_case, body, field) => {
      // Arrange
      const erp = new FakeErpService();
      const getProductsByIds = vi.spyOn(erp, 'getProductsByIds');
      const { app } = makeSut({ erp });

      // Act
      const res = await postCheckout(app, body);

      // Assert
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: expect.arrayContaining([expect.objectContaining({ field })]),
      });
      expect(getProductsByIds).not.toHaveBeenCalled();
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });
  });

  describe('business rules', () => {
    it('returns 422 PRODUCT_NOT_FOUND for a product the ERP does not know', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const res = await postCheckout(app, {
        items: [makeCheckoutItem(), makeCheckoutItem({ productId: 'nao-existe' })],
      });

      // Assert
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        code: 'PRODUCT_NOT_FOUND',
        errors: [expect.objectContaining({ field: 'items.1.productId' })],
      });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });

    it('returns 409 OUT_OF_STOCK per item and reserves nothing from the other items', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const res = await postCheckout(app, {
        items: [
          makeCheckoutItem(),
          makeCheckoutItem({
            productId: SOLD_OUT.id,
            quantity: 1,
            expectedUnitPriceCents: SOLD_OUT.priceCents,
          }),
        ],
      });

      // Assert
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'OUT_OF_STOCK',
        title: 'Out Of Stock',
        errors: [expect.objectContaining({ field: 'items.1.quantity' })],
      });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });

    it('returns 409 PRICE_CHANGED when the ERP price changed after the customer saw it', async () => {
      // Arrange
      const erp = new FakeErpService();
      erp.updateProduct(IN_STOCK.id, { priceCents: IN_STOCK.priceCents + 1000 });
      const { app } = makeSut({ erp });

      // Act
      const res = await postCheckout(app, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'PRICE_CHANGED',
        title: 'Price Changed',
        errors: [expect.objectContaining({ field: 'items.0.expectedUnitPriceCents' })],
      });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });
  });

  describe('dependency failures', () => {
    it('returns 503 PRICING_UNAVAILABLE with Retry-After when the ERP fails', async () => {
      // Arrange
      const erp = makeErpDouble(async () => {
        throw new Error('ERP fora do ar');
      });
      const { app } = makeSut({ erp });

      // Act
      const res = await postCheckout(app, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({ code: 'PRICING_UNAVAILABLE', title: 'Pricing Unavailable' });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });

    it('returns 503 at the configured deadline when the ERP never answers', async () => {
      // Arrange
      const erp = makeErpDouble(() => new Promise(() => {}));
      const { app } = makeSut({ erp });

      // Act
      const res = await postCheckout(app, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'PRICING_UNAVAILABLE' });
    });
  });

  describe('edge cases', () => {
    it('accepts the order again once the customer confirms the new price', async () => {
      // Arrange
      const newPrice = IN_STOCK.priceCents + 1000;
      const erp = new FakeErpService();
      erp.updateProduct(IN_STOCK.id, { priceCents: newPrice });
      const { app } = makeSut({ erp });
      const refused = await postCheckout(app, { items: [makeCheckoutItem()] });

      // Act
      const res = await postCheckout(app, {
        items: [makeCheckoutItem({ expectedUnitPriceCents: newPrice })],
      });

      // Assert
      expect(refused.status).toBe(409);
      expect(res.status).toBe(202);
      expect(((await res.json()) as CheckoutBody).data.totalCents).toBe(2 * newPrice);
    });

    it('sells the exact remaining stock and refuses the next unit', async () => {
      // Arrange
      const { app } = makeSut();
      const lastUnits = await postCheckout(app, { items: [makeCheckoutItem({ quantity: 5 })] });

      // Act
      const res = await postCheckout(app, { items: [makeCheckoutItem({ quantity: 1 })] });

      // Assert
      expect(lastUnits.status).toBe(202);
      expect(res.status).toBe(409);
      expect(await availableOf(IN_STOCK.id)).toBe(0);
    });
  });

  describe('happy path', () => {
    it('documents POST /checkout with 202, 409, 422 and 503 in OpenAPI', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const spec = (await (await app.request('/openapi.json')).json()) as {
        paths: Record<string, { post?: { responses: Record<string, unknown> } }>;
      };

      // Assert
      expect(Object.keys(spec.paths['/checkout']?.post?.responses ?? {})).toEqual(
        expect.arrayContaining(['202', '409', '422', '503']),
      );
    });

    it('logs checkout.placed with the orderId and the requestId', async () => {
      // Arrange
      const { app, lines } = makeSut();

      // Act
      const body = (await (await postCheckout(app, { items: [makeCheckoutItem()] })).json()) as CheckoutBody;

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({
          event: 'checkout.placed',
          orderId: body.data.orderId,
          requestId: body.meta.requestId,
        }),
      );
    });

    it('returns 202 with the pending order, its Location, and reserves the stock', async () => {
      // Arrange
      const { app } = makeSut();

      // Act
      const res = await postCheckout(app, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(202);
      const body = (await res.json()) as CheckoutBody;
      expect(body.data).toEqual({
        orderId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        status: 'PENDING',
        totalCents: 2 * IN_STOCK.priceCents,
        currency: 'BRL',
      });
      expect(body.meta.requestId).toEqual(expect.any(String));
      expect(res.headers.get('location')).toBe(`/orders/${body.data.orderId}/status`);
      expect(await availableOf(IN_STOCK.id)).toBe(3);
    });
  });
});
