import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { FakeErpService } from '@/infra/erp/index.js';
import { seedStock } from '@/modules/inventory/index.js';

const PRODUCT = seedProduct(2);
const ERP_STOCK = 100;
const ORDERS = 4;
const INVOICE_LATENCY_MS = 200;
const LEASE_MS = 300;

/** An ERP slower than the lease: one cycle of ORDERS sequential invoices outlives its own lease. */
class SlowInvoiceErp extends FakeErpService {
  override async createInvoice(...args: Parameters<FakeErpService['createInvoice']>) {
    await sleep(INVOICE_LATENCY_MS);
    return super.createInvoice(...args);
  }
}

describe('reconciliation and ERP stock: overlapping cycles', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [{ productId: PRODUCT.id, available: ERP_STOCK }]);
  });
  afterEach(() => database.close());

  const makeSut = () => {
    const erp = new SlowInvoiceErp();
    erp.updateProduct(PRODUCT.id, { stockOnHand: ERP_STOCK });
    const app = createTestApp({
      database,
      erp,
      // settleMs is also the lease of the cycle.
      reconciliation: {
        batchSize: 20,
        settleMs: LEASE_MS,
        maxAttempts: 5,
        retry: { baseMs: 1_000, maxMs: 10_000 },
      },
    });
    return { ...app, erp };
  };

  /** Uncertain orders with no invoice in the ERP, so the cycle has to invoice each one again. */
  const placeUncertainOrders = async ({ client, useCases }: ReturnType<typeof makeSut>) => {
    const orderIds: string[] = [];
    for (let i = 0; i < ORDERS; i++) {
      const checkout = await client.post<{ data: { orderId: string } }>(
        '/checkout',
        { items: [{ productId: PRODUCT.id, quantity: 1, expectedUnitPriceCents: PRODUCT.priceCents }] },
        { headers: { 'idempotency-key': randomUUID() } },
      );
      const { orderId } = checkout.body.data;
      await useCases.forceOrderStatus.execute({ orderId, status: 'RECONCILING' });
      orderIds.push(orderId);
    }
    return orderIds;
  };

  it('issues one invoice per order when a second cycle starts after the lease of the first expired', async () => {
    // Arrange
    const sut = makeSut();
    const orderIds = await placeUncertainOrders(sut);
    await sleep(LEASE_MS + 50);

    // Act: two replicas; the second starts while the first is still calling the ERP, its lease expired.
    const first = sut.useCases.reconcileOrders.runOnce();
    await sleep(LEASE_MS + 50);
    const second = sut.useCases.reconcileOrders.runOnce();
    await Promise.all([first, second]);

    // Assert
    const invoicesPerOrder = orderIds.map(
      (orderId) => sut.erp.issuedInvoices().filter((invoice) => invoice.request.orderId === orderId).length,
    );
    expect(invoicesPerOrder).toEqual(orderIds.map(() => 1));
  });

  it('lowers the ERP stock once per order when two cycles overlap', async () => {
    // Arrange
    const sut = makeSut();
    await placeUncertainOrders(sut);
    await sleep(LEASE_MS + 50);

    // Act
    const first = sut.useCases.reconcileOrders.runOnce();
    await sleep(LEASE_MS + 50);
    const second = sut.useCases.reconcileOrders.runOnce();
    await Promise.all([first, second]);

    // Assert
    const [product] = await sut.erp.getProductsByIds([PRODUCT.id]);
    expect(product?.stockOnHand).toBe(ERP_STOCK - ORDERS);
  });
});
