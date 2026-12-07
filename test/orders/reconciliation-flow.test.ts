import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { seedMirror } from '@test/helpers/mirror.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { ErpFaultSettings, ErpHeldCalls, FakeErpService, UnstableErpService } from '@/infra/erp/index.js';
import { productStock } from '@/modules/inventory/index.js';
import type { ReconciliationSummary } from '@/modules/orders/index.js';

const PRODUCT = seedProduct(2);
const INITIAL_STOCK = 5;
const RUN_PATH = '/devtools/reconciliation/run';

type StatusBody = { data: { status: string } };

describe('reconciliation flow: uncertain invoice → devtools cycle → final status', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedMirror(database, [{ productId: PRODUCT.id, onHand: INITIAL_STOCK }]);
  });
  afterEach(() => database.close());

  /** The app's ERP is the fake behind the fault decorator; a short invoice timeout keeps the test fast. */
  const makeSut = () => {
    const { logger } = createTestLogger();
    const fake = new FakeErpService();
    const erpFaults = new ErpFaultSettings({ logger });
    const erpHeldCalls = new ErpHeldCalls({ logger });
    const erp = new UnstableErpService({ inner: fake, faults: erpFaults, heldCalls: erpHeldCalls, logger });
    const app = createTestApp({ database, erp, erpFaults, erpHeldCalls, erpInvoiceTimeoutMs: 50 });
    return { ...app, fake };
  };

  /** Checkout, then the worker handling its `order.placed` event once. */
  const placeAndInvoice = async ({ client, useCases }: ReturnType<typeof makeSut>) => {
    const checkout = await client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: 2, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );
    const { orderId } = checkout.body.data;
    const [event] = await database.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, orderId));
    if (!event) throw new Error('esperava o evento do pedido no outbox');
    await useCases.handleOrderPlaced.execute({
      id: event.id,
      type: event.type,
      payload: event.payload,
      correlationId: event.correlationId,
    });
    return orderId;
  };

  const stockRow = async (productId: string) => {
    const [row] = await database.db
      .select({ onHand: productStock.onHand, reserved: productStock.reserved })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row;
  };

  describe('dependency failures', () => {
    it('keeps the order RECONCILING when the ERP cannot say whether the invoice exists', async () => {
      // Arrange
      const sut = makeSut();
      await sut.client.put('/devtools/erp/faults/scenarios/invoice-down', {});
      const orderId = await placeAndInvoice(sut);
      await sut.client.put('/devtools/erp/faults/scenarios/lookup-down', {});

      // Act
      const run = await sut.client.post<{ data: ReconciliationSummary }>(RUN_PATH, {});

      // Assert
      expect(run.body.data.retried).toBe(1);
      const status = await sut.client.get<StatusBody>(`/orders/${orderId}/status`);
      expect(status.body.data.status).toBe('RECONCILING');
      expect(sut.fake.issuedInvoices()).toHaveLength(0);
      expect(sut.lines).toContainEqual(
        expect.objectContaining({ event: 'reconciliation.attempt_failed', stage: 'lookup' }),
      );
    });
  });

  describe('edge cases', () => {
    it('does not exist without devtools (production)', async () => {
      // Arrange
      const { client } = createTestApp({ database, devtools: false });

      // Act
      const res = await client.post(RUN_PATH, {});

      // Assert
      expect(res.status).toBe(404);
    });
  });

  describe('happy path', () => {
    it('confirms the invoice issued after the timeout, without issuing another', async () => {
      // Arrange
      const sut = makeSut();
      await sut.client.put('/devtools/erp/faults/scenarios/invoice-lost-response', {});
      const orderId = await placeAndInvoice(sut);
      const uncertain = await sut.client.get<StatusBody>(`/orders/${orderId}/status`);
      await sut.client.delete('/devtools/erp/faults');

      // Act
      const run = await sut.client.post<{ data: ReconciliationSummary }>(RUN_PATH, {});

      // Assert
      expect(uncertain.body.data.status).toBe('RECONCILING');
      expect(run.status).toBe(200);
      expect(run.body.data).toEqual({ invoiced: 1, reinvoiced: 0, failed: 0, retried: 0, exhausted: 0 });
      const status = await sut.client.get<StatusBody>(`/orders/${orderId}/status`);
      expect(status.body.data.status).toBe('INVOICED');
      expect(sut.fake.issuedInvoices()).toHaveLength(1);
      expect(sut.lines).toContainEqual(
        expect.objectContaining({ event: 'order.reconciled', orderId, outcome: 'found_invoice' }),
      );
    });

    it('confirms an invoice the ERP issued by hand after the worker timed out', async () => {
      // Arrange
      const sut = makeSut();
      await sut.client.put('/devtools/erp/faults/scenarios/manual-invoicing', {});
      const orderId = await placeAndInvoice(sut);
      await sut.client.delete('/devtools/erp/faults');
      const held = await sut.client.get<{ data: { items: { id: string; orderId: string }[] } }>(
        '/devtools/erp/held-calls',
      );
      const [call] = held.body.data.items;
      await sut.client.post(`/devtools/erp/held-calls/${call?.id}/release`, { outcome: 'answer' });

      // Act
      const run = await sut.client.post<{ data: ReconciliationSummary }>(RUN_PATH, {});

      // Assert
      expect(call?.orderId).toBe(orderId);
      expect(run.body.data.invoiced).toBe(1);
      const [invoice] = sut.fake.issuedInvoices();
      expect(sut.fake.issuedInvoices()).toHaveLength(1);
      expect(sut.lines).toContainEqual(
        expect.objectContaining({ event: 'order.reconciled', orderId, invoiceId: invoice?.invoiceId }),
      );
    });

    it('invoices again when the ERP failed before issuing, releasing the reservation and leaving on_hand to the sync', async () => {
      // Arrange
      const sut = makeSut();
      await sut.client.put('/devtools/erp/faults/scenarios/invoice-down', {});
      const orderId = await placeAndInvoice(sut);
      await sut.client.delete('/devtools/erp/faults');

      // Act
      const run = await sut.client.post<{ data: ReconciliationSummary }>(RUN_PATH, {});

      // Assert
      expect(run.body.data.reinvoiced).toBe(1);
      const status = await sut.client.get<StatusBody>(`/orders/${orderId}/status`);
      expect(status.body.data.status).toBe('INVOICED');
      expect(sut.fake.issuedInvoices()).toHaveLength(1);
      expect(await stockRow(PRODUCT.id)).toEqual({ onHand: INITIAL_STOCK, reserved: 0 });
    });
  });
});
