import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { outboxEvents } from '@/infra/database/schema.js';
import { FakeErpService } from '@/infra/erp/index.js';
import { productStock } from '@/modules/inventory/index.js';

const PRODUCT = seedProduct(2);
const ERP_STOCK = 5;
const QUANTITY = 2;
const INVOICE_TIMEOUT_MS = 50;

/** Runs right after the ERP issued the invoice, before the store learns the outcome. */
type AfterIssue = () => Promise<void>;

/** Issues the invoice, then runs the hook: what a sync cycle of another replica does in that gap. */
class HookedErp extends FakeErpService {
  afterIssue: AfterIssue = async () => {};

  override async createInvoice(...args: Parameters<FakeErpService['createInvoice']>) {
    const invoice = await super.createInvoice(...args);
    await this.afterIssue();
    return invoice;
  }
}

describe('stock mirror: on_hand after an invoice and a sync cross each other', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  const makeSut = async () => {
    const erp = new HookedErp();
    erp.updateProduct(PRODUCT.id, { stockOnHand: ERP_STOCK });
    const app = createTestApp({ database, erp, erpInvoiceTimeoutMs: INVOICE_TIMEOUT_MS });
    await app.useCases.syncProducts.runOnce();
    return { ...app, erp };
  };

  const readMirror = async () => {
    const [row] = await database.db
      .select({ onHand: productStock.onHand, reserved: productStock.reserved })
      .from(productStock)
      .where(eq(productStock.productId, PRODUCT.id));
    if (!row) throw new Error('esperava a linha do produto no espelho');
    return row;
  };

  const erpStock = async (erp: FakeErpService) => {
    const [product] = await erp.getProductsByIds([PRODUCT.id]);
    if (!product) throw new Error('esperava o produto no ERP');
    return product.stockOnHand;
  };

  /** Checkout, then the worker handling its `order.placed` event once. */
  const placeAndInvoice = async ({ client, useCases }: Awaited<ReturnType<typeof makeSut>>) => {
    const checkout = await client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: QUANTITY, expectedUnitPriceCents: PRODUCT.priceCents }] },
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

  it('keeps on_hand equal to the ERP when the invoice timed out and the reconciliation finds it after a sync', async () => {
    // Arrange: the ERP issues the invoice but answers after the worker's timeout, so the order goes to
    // RECONCILING; a sync then mirrors the lowered stock.
    const sut = await makeSut();
    sut.erp.afterIssue = () => sleep(INVOICE_TIMEOUT_MS * 3);
    await placeAndInvoice(sut);
    await sleep(INVOICE_TIMEOUT_MS * 3);
    await sut.useCases.syncProducts.runOnce();

    // Act
    await sut.useCases.reconcileOrders.runOnce();

    // Assert
    expect(await readMirror()).toEqual({ onHand: await erpStock(sut.erp), reserved: 0 });
  });

  it('matches the ERP after the next sync when the reconciliation found the invoice before any sync', async () => {
    // Arrange
    const sut = await makeSut();
    sut.erp.afterIssue = () => sleep(INVOICE_TIMEOUT_MS * 3);
    await placeAndInvoice(sut);
    await sleep(INVOICE_TIMEOUT_MS * 3);
    await sut.useCases.reconcileOrders.runOnce();

    // Act
    await sut.useCases.syncProducts.runOnce();

    // Assert
    expect(await readMirror()).toEqual({ onHand: await erpStock(sut.erp), reserved: 0 });
  });

  it('matches the ERP after the next sync when a sync ran between the invoice and the INVOICED transition', async () => {
    // Arrange: the mirror takes the ERP's post-invoice stock, and only then the worker lowers on_hand.
    const sut = await makeSut();
    sut.erp.afterIssue = async () => {
      await sut.useCases.syncProducts.runOnce();
    };
    await placeAndInvoice(sut);

    // Act
    await sut.useCases.syncProducts.runOnce();

    // Assert
    expect((await readMirror()).onHand).toBe(await erpStock(sut.erp));
  });

  it('leaves on_hand above the ERP until the next sync when the reconciliation issues the invoice itself', async () => {
    // Arrange
    const sut = await makeSut();
    const checkout = await sut.client.post<{ data: { orderId: string } }>(
      '/checkout',
      { items: [{ productId: PRODUCT.id, quantity: QUANTITY, expectedUnitPriceCents: PRODUCT.priceCents }] },
      { headers: { 'idempotency-key': randomUUID() } },
    );
    // Uncertain with no invoice in the ERP: the cycle has to invoice it again.
    await sut.useCases.forceOrderStatus.execute({
      orderId: checkout.body.data.orderId,
      status: 'RECONCILING',
    });

    // Act
    await sut.useCases.reconcileOrders.runOnce();
    const afterReconciliation = await readMirror();
    await sut.useCases.syncProducts.runOnce();

    // Assert: accepted trade-off, only the reservation is released and the stock comes with the next sync.
    expect(afterReconciliation).toEqual({ onHand: ERP_STOCK, reserved: 0 });
    expect(await readMirror()).toEqual({ onHand: await erpStock(sut.erp), reserved: 0 });
  });

  it('lowers on_hand once when no sync runs between the invoice and the INVOICED transition', async () => {
    // Arrange
    const sut = await makeSut();

    // Act
    await placeAndInvoice(sut);

    // Assert
    expect(await readMirror()).toEqual({ onHand: ERP_STOCK - QUANTITY, reserved: 0 });
  });
});
