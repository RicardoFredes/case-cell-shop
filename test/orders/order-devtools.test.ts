import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import type { TestClient } from '@test/helpers/client.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { productStock, sellableStock } from '@/modules/inventory/index.js';
import { orders } from '@/modules/orders/index.js';

const PRODUCT = seedProduct(2);
const INITIAL_STOCK = 5;

describe('PUT /devtools/orders/{orderId}/status', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: INITIAL_STOCK }]);
  });
  afterEach(() => database.close());

  const makeSut = (devtools = true) => createTestApp({ database, devtools });

  /** Without the worker running, the order stays PENDING. */
  const placeOrder = async (client: TestClient) => {
    const res = await client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 2, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );
    return res.body.data.orderId;
  };

  const forceStatus = (client: TestClient, orderId: string, status: string) =>
    client.put<{ data: { orderId: string; status: string }; code?: string }>(
      `/devtools/orders/${orderId}/status`,
      { status },
    );

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: sellableStock })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  describe('invalid input', () => {
    it('returns 422 for a status the worker never reaches', async () => {
      // Arrange
      const { client } = makeSut();
      const orderId = await placeOrder(client);

      // Act
      const res = await forceStatus(client, orderId, 'PENDING');

      // Assert
      expect(res.status).toBe(422);
    });
  });

  describe('business rules', () => {
    it('does not exist when devtools are off (production)', async () => {
      // Arrange
      const { client } = makeSut(false);
      const orderId = await placeOrder(client);

      // Act
      const res = await forceStatus(client, orderId, 'FAILED');
      const openapi = await client.get<{ paths: Record<string, unknown> }>('/openapi.json');

      // Assert
      expect(res.status).toBe(404);
      expect(Object.keys(openapi.body.paths).filter((path) => path.startsWith('/devtools'))).toEqual([]);
    });

    it('returns 404 ORDER_NOT_FOUND for an unknown order', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await forceStatus(client, randomUUID(), 'FAILED');

      // Assert
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('ORDER_NOT_FOUND');
    });

    it('returns 409 ORDER_NOT_PENDING for an order already INVOICED', async () => {
      // Arrange
      const { client } = makeSut();
      const orderId = await placeOrder(client);
      await forceStatus(client, orderId, 'INVOICED');

      // Act
      const res = await forceStatus(client, orderId, 'FAILED');

      // Assert
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('ORDER_NOT_PENDING');
      expect(await availableOf(PRODUCT.id)).toBe(INITIAL_STOCK - 2);
    });
  });

  describe('happy path', () => {
    it('fails the order and returns the stock', async () => {
      // Arrange
      const { client } = makeSut();
      const orderId = await placeOrder(client);

      // Act
      const res = await forceStatus(client, orderId, 'FAILED');

      // Assert
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ orderId, status: 'FAILED' });
      expect(await availableOf(PRODUCT.id)).toBe(INITIAL_STOCK);
      const status = await client.get<{ data: { status: string } }>(`/orders/${orderId}/status`);
      expect(status.body.data.status).toBe('FAILED');
    });

    it('invoices the order with a simulated invoice id', async () => {
      // Arrange
      const { client } = makeSut();
      const orderId = await placeOrder(client);

      // Act
      const res = await forceStatus(client, orderId, 'INVOICED');

      // Assert
      expect(res.status).toBe(200);
      const [row] = await database.db
        .select({ invoiceId: orders.invoiceId })
        .from(orders)
        .where(eq(orders.id, orderId));
      expect(row?.invoiceId).toMatch(/^devtools-/);
    });
  });
});
