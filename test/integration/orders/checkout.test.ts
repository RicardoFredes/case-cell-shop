import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import type { TestClient } from '@test/helpers/client.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { makeErpDouble, seedProduct } from '@test/helpers/erp.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { type ErpService, FakeErpService } from '@/infra/erp/index.js';
import { productStock, productSyncState, sellableStock } from '@/modules/inventory/index.js';

const IN_STOCK = seedProduct(0);
const SOLD_OUT = seedProduct(1);

type CheckoutItem = { productId: string; quantity: number; expectedUnitPriceCents: number };
type CheckoutBody = {
  data: { orderId: string; status: string; totalCents: number; currency: string };
  meta: { requestId: string };
};

// Default order: 2 units of the in-stock product, at the current ERP price.
const makeCheckoutItem = (overrides: Partial<CheckoutItem> = {}): CheckoutItem => ({
  productId: IN_STOCK.id,
  quantity: 2,
  expectedUnitPriceCents: IN_STOCK.priceCents,
  ...overrides,
});

describe('POST /checkout', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [
      { productId: IN_STOCK.id, onHand: 5 },
      { productId: SOLD_OUT.id, onHand: 0 },
    ]);
  });
  afterEach(() => database.close());

  const makeSut = (overrides: { erp?: ErpService } = {}) => createTestApp({ database, ...overrides });

  /** The fake ERP holding the same stock the mirror was seeded with, so a sync changes only what the test changed. */
  const makeErp = () => {
    const erp = new FakeErpService();
    erp.updateProduct(IN_STOCK.id, { stockOnHand: 5 });
    erp.updateProduct(SOLD_OUT.id, { stockOnHand: 0 });
    return erp;
  };

  /** A fresh Idempotency-Key per call unless the test fixes one; `null` sends no header at all. */
  const postCheckout = (
    client: TestClient,
    body: unknown,
    { idempotencyKey = randomUUID() }: { idempotencyKey?: string | null } = {},
  ) =>
    client.post<CheckoutBody>('/checkout', body, {
      headers: idempotencyKey === null ? {} : { 'idempotency-key': idempotencyKey },
    });

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: sellableStock })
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
      const { client } = makeSut({ erp });

      // Act
      const res = await postCheckout(client, body);

      // Assert
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: expect.arrayContaining([expect.objectContaining({ field })]),
      });
      expect(getProductsByIds).not.toHaveBeenCalled();
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });
  });

  describe('business rules', () => {
    it('returns 422 PRODUCT_NOT_FOUND for a product the mirror does not have', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await postCheckout(client, {
        items: [makeCheckoutItem(), makeCheckoutItem({ productId: 'nao-existe' })],
      });

      // Assert
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: 'PRODUCT_NOT_FOUND',
        errors: [expect.objectContaining({ field: 'items.1.productId' })],
      });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });

    it('returns 409 OUT_OF_STOCK per item and reserves nothing from the other items', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await postCheckout(client, {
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
      expect(res.body).toMatchObject({
        code: 'OUT_OF_STOCK',
        title: 'Out Of Stock',
        errors: [expect.objectContaining({ field: 'items.1.quantity' })],
      });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });

    it('returns 409 OUT_OF_STOCK once a sync mirrors the stock the ERP lowered to zero', async () => {
      // Arrange
      const erp = makeErp();
      const { client, useCases } = makeSut({ erp });
      erp.updateProduct(IN_STOCK.id, { stockOnHand: 0 });
      await useCases.syncProducts.runOnce();

      // Act
      const res = await postCheckout(client, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'OUT_OF_STOCK' });
    });

    it('returns 409 PRICE_CHANGED once a sync mirrors the price the ERP changed after the customer saw it', async () => {
      // Arrange
      const erp = makeErp();
      const { client, useCases } = makeSut({ erp });
      erp.updateProduct(IN_STOCK.id, { priceCents: IN_STOCK.priceCents + 1000 });
      await useCases.syncProducts.runOnce();

      // Act
      const res = await postCheckout(client, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'PRICE_CHANGED',
        title: 'Price Changed',
        errors: [expect.objectContaining({ field: 'items.0.expectedUnitPriceCents' })],
      });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });
  });

  describe('idempotency', () => {
    it.each([
      ['missing', undefined, 'IDEMPOTENCY_KEY_MISSING'],
      ['empty', '', 'IDEMPOTENCY_KEY_INVALID'],
      ['longer than 255 characters', 'k'.repeat(256), 'IDEMPOTENCY_KEY_INVALID'],
    ])('returns 400 when the Idempotency-Key is %s, without calling the ERP', async (_case, key, code) => {
      // Arrange
      const erp = new FakeErpService();
      const getProductsByIds = vi.spyOn(erp, 'getProductsByIds');
      const { client } = makeSut({ erp });

      // Act
      const res = await postCheckout(
        client,
        { items: [makeCheckoutItem()] },
        { idempotencyKey: key ?? null },
      );

      // Assert
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code });
      expect(getProductsByIds).not.toHaveBeenCalled();
    });

    it('returns 422 IDEMPOTENCY_KEY_REUSED for the same key with a different body', async () => {
      // Arrange
      const { client } = makeSut();
      await postCheckout(client, { items: [makeCheckoutItem()] }, { idempotencyKey: 'key-1' });

      // Act
      const res = await postCheckout(
        client,
        { items: [makeCheckoutItem({ quantity: 1 })] },
        { idempotencyKey: 'key-1' },
      );

      // Assert
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', title: 'Idempotency Key Reused' });
      expect(await availableOf(IN_STOCK.id)).toBe(3);
    });

    it('runs a failed checkout again when retried with the same key', async () => {
      // Arrange
      const { client } = makeSut();
      const body = { items: [makeCheckoutItem({ quantity: 6 })] };
      const refused = await postCheckout(client, body, { idempotencyKey: 'key-1' });
      await database.db
        .update(productStock)
        .set({ onHand: 10 })
        .where(eq(productStock.productId, IN_STOCK.id));

      // Act
      const res = await postCheckout(client, body, { idempotencyKey: 'key-1' });

      // Assert
      expect(refused.status).toBe(409);
      expect(res.status).toBe(202);
      expect(res.headers.get('idempotent-replayed')).toBeNull();
      expect(await availableOf(IN_STOCK.id)).toBe(4);
    });

    it('creates two orders for the same body sent with two different keys', async () => {
      // Arrange
      const { client } = makeSut();
      const body = { items: [makeCheckoutItem()] };

      // Act
      const first = await postCheckout(client, body);
      const second = await postCheckout(client, body);

      // Assert
      expect(second.body.data.orderId).not.toBe(first.body.data.orderId);
      expect(await availableOf(IN_STOCK.id)).toBe(1);
    });

    it('replays the same order when only the payment data differs, since it is not part of the request hash', async () => {
      // Arrange
      const { client } = makeSut();
      const items = [makeCheckoutItem()];
      const first = await postCheckout(
        client,
        { items, payment: { method: 'card', token: 'tok_fake' } },
        { idempotencyKey: 'key-1' },
      );

      // Act
      const retry = await postCheckout(
        client,
        { items, payment: { method: 'pix' } },
        { idempotencyKey: 'key-1' },
      );

      // Assert
      expect(retry.status).toBe(202);
      expect(retry.headers.get('idempotent-replayed')).toBe('true');
      expect(retry.body.data).toEqual(first.body.data);
    });

    it('replays the same order for the same key and body, reserving the stock once', async () => {
      // Arrange
      const { client } = makeSut();
      const body = { items: [makeCheckoutItem()] };
      const first = await postCheckout(client, body, { idempotencyKey: 'key-1' });

      // Act
      const retry = await postCheckout(client, body, { idempotencyKey: 'key-1' });

      // Assert
      expect(retry.status).toBe(202);
      expect(retry.headers.get('idempotent-replayed')).toBe('true');
      expect(retry.body.data).toEqual(first.body.data);
      expect(retry.headers.get('location')).toBe(first.headers.get('location'));
      expect(first.headers.get('idempotent-replayed')).toBeNull();
      expect(await availableOf(IN_STOCK.id)).toBe(3);
    });
  });

  describe('dependency failures', () => {
    it('returns 503 PRICING_UNAVAILABLE with Retry-After when no product sync succeeded within the tolerance', async () => {
      // Arrange
      await database.db.delete(productSyncState);
      const { client } = makeSut();

      // Act
      const res = await postCheckout(client, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(res.body).toMatchObject({ code: 'PRICING_UNAVAILABLE', title: 'Pricing Unavailable' });
      expect(await availableOf(IN_STOCK.id)).toBe(5);
    });

    it('keeps selling with the mirrored price while the ERP is down', async () => {
      // Arrange
      const down = async () => {
        throw new Error('ERP fora do ar');
      };
      const erp = makeErpDouble({
        listProducts: down,
        listProductsUpdatedSince: down,
        getProductsByIds: down,
      });
      const { client } = makeSut({ erp });

      // Act
      const res = await postCheckout(client, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(202);
      expect(res.body.data.totalCents).toBe(2 * IN_STOCK.priceCents);
    });
  });

  describe('edge cases', () => {
    it('accepts the order again once the customer confirms the new price', async () => {
      // Arrange
      const newPrice = IN_STOCK.priceCents + 1000;
      const erp = makeErp();
      const { client, useCases } = makeSut({ erp });
      erp.updateProduct(IN_STOCK.id, { priceCents: newPrice });
      await useCases.syncProducts.runOnce();
      const refused = await postCheckout(client, { items: [makeCheckoutItem()] });

      // Act
      const res = await postCheckout(client, {
        items: [makeCheckoutItem({ expectedUnitPriceCents: newPrice })],
      });

      // Assert
      expect(refused.status).toBe(409);
      expect(res.status).toBe(202);
      expect(res.body.data.totalCents).toBe(2 * newPrice);
    });

    it('keeps the units of pending orders reserved when a sync writes the stock again', async () => {
      // Arrange
      const erp = makeErp();
      const { client, useCases } = makeSut({ erp });
      await postCheckout(client, { items: [makeCheckoutItem({ quantity: 2 })] });

      // Act
      await useCases.syncProducts.runOnce();

      // Assert
      expect(await availableOf(IN_STOCK.id)).toBe(3);
    });

    it('sells the exact remaining stock and refuses the next unit', async () => {
      // Arrange
      const { client } = makeSut();
      const lastUnits = await postCheckout(client, { items: [makeCheckoutItem({ quantity: 5 })] });

      // Act
      const res = await postCheckout(client, { items: [makeCheckoutItem({ quantity: 1 })] });

      // Assert
      expect(lastUnits.status).toBe(202);
      expect(res.status).toBe(409);
      expect(await availableOf(IN_STOCK.id)).toBe(0);
    });
  });

  describe('happy path', () => {
    it('documents POST /checkout with 202, 409, 422 and 503 in OpenAPI', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body: spec } = await client.get<{
        paths: Record<string, { post?: { responses: Record<string, unknown> } }>;
      }>('/openapi.json');

      // Assert
      expect(Object.keys(spec.paths['/checkout']?.post?.responses ?? {})).toEqual(
        expect.arrayContaining(['202', '409', '422', '503']),
      );
    });

    it('documents the required Idempotency-Key header and the 400 response in OpenAPI', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body: spec } = await client.get<{
        paths: Record<
          string,
          {
            post?: {
              parameters?: Array<{ name: string; in: string; required?: boolean }>;
              responses: Record<string, unknown>;
            };
          }
        >;
      }>('/openapi.json');

      // Assert
      const operation = spec.paths['/checkout']?.post;
      expect(operation?.parameters).toContainEqual(
        expect.objectContaining({ name: 'idempotency-key', in: 'header', required: true }),
      );
      expect(Object.keys(operation?.responses ?? {})).toContain('400');
    });

    it('logs checkout.placed with the orderId and the requestId', async () => {
      // Arrange
      const { client, lines } = makeSut();

      // Act
      const { body } = await postCheckout(client, { items: [makeCheckoutItem()] });

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({
          event: 'checkout.placed',
          orderId: body.data.orderId,
          requestId: body.meta.requestId,
        }),
      );
    });

    it('stores the order.placed event with the correlation id of the request', async () => {
      // Arrange
      const { client } = makeSut();
      const correlationId = randomUUID();

      // Act
      const res = await client.post<CheckoutBody>(
        '/checkout',
        { items: [makeCheckoutItem()] },
        { headers: { 'idempotency-key': randomUUID(), 'x-correlation-id': correlationId } },
      );

      // Assert
      expect(res.headers.get('x-correlation-id')).toBe(correlationId);
      expect(await database.db.select().from(outboxEvents)).toEqual([
        expect.objectContaining({
          type: 'order.placed',
          aggregateId: res.body.data.orderId,
          correlationId,
          publishedAt: null,
        }),
      ]);
    });

    it('accepts any object as payment data and keeps it out of the logs and of the stored event', async () => {
      // Arrange
      const { client, lines } = makeSut();
      const payment = { method: 'card', token: 'tok_secret', anything: { nested: [1, 2] } };

      // Act
      const res = await postCheckout(client, { items: [makeCheckoutItem()], payment });

      // Assert
      expect(res.status).toBe(202);
      expect(JSON.stringify(lines)).not.toContain('tok_secret');
      expect(JSON.stringify(await database.db.select().from(outboxEvents))).not.toContain('tok_secret');
    });

    it('returns 202 with the pending order, its Location, and reserves the stock', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await postCheckout(client, { items: [makeCheckoutItem()] });

      // Assert
      expect(res.status).toBe(202);
      const { body } = res;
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
