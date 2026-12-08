import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import type { TestClient } from '@test/helpers/client.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { handleOrderEvents } from '@test/helpers/order-events.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { CATALOG_SEED, FakeErpService } from '@/infra/erp/index.js';
import { orders } from '@/modules/orders/index.js';

const PRODUCT = CATALOG_SEED[0];
if (!PRODUCT) throw new Error('CATALOG_SEED vazio');

type StatusBody = {
  data: {
    orderId: string;
    status: string;
    paymentStatus: string | null;
    totalCents: number;
    currency: string;
    createdAt: string;
  };
  meta: { requestId: string };
};

describe('GET /orders/{orderId}/status', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: 5 }]);
  });
  afterEach(() => database.close());

  const makeSut = () => createTestApp({ database });

  const placeOrder = (client: TestClient) =>
    client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 2, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );

  describe('invalid input', () => {
    it('returns 422 for an orderId that is not a UUID', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.get('/orders/not-a-uuid/status');

      // Assert
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: [expect.objectContaining({ field: 'orderId' })],
      });
    });
  });

  describe('business rules', () => {
    it('returns 404 ORDER_NOT_FOUND for a UUID without an order', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.get(`/orders/${randomUUID()}/status`);

      // Assert
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'ORDER_NOT_FOUND', title: 'Order Not Found' });
    });
  });

  describe('edge cases', () => {
    it.each(['INVOICED', 'FAILED'] as const)(
      'omits Retry-After once the order is %s (final)',
      async (status) => {
        // Arrange
        const { client } = makeSut();
        const checkout = await placeOrder(client);
        const { orderId } = checkout.body.data;
        // No invoicing flow exists yet, so the final status is written straight to the table.
        await database.db.update(orders).set({ status }).where(eq(orders.id, orderId));

        // Act
        const res = await client.get<StatusBody>(`/orders/${orderId}/status`);

        // Assert
        expect(res.body.data.status).toBe(status);
        expect(res.headers.get('retry-after')).toBeNull();
        expect(res.headers.get('cache-control')).toBe('no-store');
      },
    );
  });

  describe('payment', () => {
    it('shows the payment AUTHORIZED once the gateway approves and CAPTURED after the settlement', async () => {
      // Arrange
      const erp = new FakeErpService();
      erp.updateProduct(PRODUCT.id, { stockOnHand: 5 });
      const { client, useCases } = createTestApp({ database, erp });
      const checkout = await placeOrder(client);
      const { orderId } = checkout.body.data;
      await handleOrderEvents(database.db, useCases, orderId);
      const invoiced = await client.get<StatusBody>(`/orders/${orderId}/status`);

      // Act
      await useCases.settlePayments.runOnce();
      const settled = await client.get<StatusBody>(`/orders/${orderId}/status`);

      // Assert
      expect(invoiced.body.data).toMatchObject({ status: 'INVOICED', paymentStatus: 'AUTHORIZED' });
      expect(settled.body.data).toMatchObject({ status: 'INVOICED', paymentStatus: 'CAPTURED' });
    });
  });

  describe('happy path', () => {
    it('documents the route with 200, 404, 422 and the four statuses in OpenAPI', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const { body: spec } = await client.get<{
        paths: Record<string, { get?: { responses: Record<string, unknown> } }>;
        components: { schemas: Record<string, { properties?: Record<string, { enum?: string[] }> }> };
      }>('/openapi.json');

      // Assert
      expect(Object.keys(spec.paths['/orders/{orderId}/status']?.get?.responses ?? {})).toEqual(
        expect.arrayContaining(['200', '404', '422']),
      );
      expect(spec.components.schemas.OrderStatus?.properties?.status?.enum).toEqual([
        'PENDING',
        'INVOICED',
        'RECONCILING',
        'FAILED',
      ]);
    });

    it('follows the checkout Location to the pending order, uncached, with a polling hint', async () => {
      // Arrange
      const { client } = makeSut();
      const checkout = await placeOrder(client);
      const location = checkout.headers.get('location') ?? '';

      // Act
      const res = await client.get<StatusBody>(location);

      // Assert
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        orderId: checkout.body.data.orderId,
        status: 'PENDING',
        paymentStatus: null,
        totalCents: 2 * PRODUCT.priceCents,
        currency: 'BRL',
        createdAt: expect.any(String),
      });
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('retry-after')).toBe('2');
    });
  });
});
