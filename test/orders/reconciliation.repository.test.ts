import { randomUUID } from 'node:crypto';
import { createPostgresTestDatabase, createTestDatabase } from '@test/helpers/database.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { productStock, seedStock, sellableStock } from '@/modules/inventory/index.js';
import { DrizzleOrderRepository, orders } from '@/modules/orders/index.js';

const ITEMS = [
  { productId: 'a', quantity: 2, unitPriceCents: 1000 },
  { productId: 'b', quantity: 1, unitPriceCents: 1000 },
];

/** Settled at once and with room for attempts: each test changes only what it is about. */
const DUE_NOW = { settleMs: 0, leaseMs: 60_000, limit: 10, maxAttempts: 5 };

const placeOrder = async (sut: DrizzleOrderRepository) => {
  const orderId = randomUUID();
  await sut.placeOrder({
    orderId,
    idempotencyKey: randomUUID(),
    requestHash: 'hash',
    totalCents: 3000,
    currency: 'BRL',
    items: ITEMS,
    correlationId: 'corr',
  });
  return orderId;
};

/** A `PENDING` order claimed for invoicing whose outcome never came. */
const placeUncertainOrder = async (sut: DrizzleOrderRepository) => {
  const orderId = await placeOrder(sut);
  await sut.claimInvoicing(orderId);
  return orderId;
};

const seed = (database: Database) =>
  seedStock(database, [
    { productId: 'a', onHand: 100 },
    { productId: 'b', onHand: 100 },
  ]);

describe('DrizzleOrderRepository reconciliation', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
    await seed(database);
  });
  afterEach(() => database.close());

  const makeSut = () => ({ sut: new DrizzleOrderRepository(database.db) });

  const orderRow = async (orderId: string) => {
    const [row] = await database.db.select().from(orders).where(eq(orders.id, orderId));
    return row;
  };

  describe('business rules', () => {
    it.each([
      { case: 'a PENDING order never claimed', prepare: placeOrder },
      {
        case: 'an INVOICED order',
        prepare: async (sut: DrizzleOrderRepository) => {
          const orderId = await placeUncertainOrder(sut);
          await sut.markInvoiced(orderId, 'nf-1');
          return orderId;
        },
      },
      {
        case: 'a FAILED order',
        prepare: async (sut: DrizzleOrderRepository) => {
          const orderId = await placeUncertainOrder(sut);
          await sut.markFailed(orderId, 'erp_rejected');
          return orderId;
        },
      },
    ])('does not take $case', async ({ prepare }) => {
      // Arrange
      const { sut } = makeSut();
      await prepare(sut);

      // Act
      const candidates = await sut.claimForReconciliation(DUE_NOW);

      // Assert
      expect(candidates).toEqual([]);
    });

    it('does not take an order whose claim is younger than the settle window', async () => {
      // Arrange
      const { sut } = makeSut();
      await placeUncertainOrder(sut);

      // Act
      const candidates = await sut.claimForReconciliation({ ...DUE_NOW, settleMs: 60_000 });

      // Assert
      expect(candidates).toEqual([]);
    });

    it('does not take an order that already spent every attempt', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);
      await sut.scheduleReconciliation(orderId, { attempts: 5, delayMs: 0, reason: 'lookup_timeout' });

      // Act
      const candidates = await sut.claimForReconciliation({ ...DUE_NOW, ignoreSchedule: true });

      // Assert
      expect(candidates).toEqual([]);
    });
  });

  describe('edge cases', () => {
    it('leases the orders it takes: an immediate second claim gets none', async () => {
      // Arrange
      const { sut } = makeSut();
      await placeUncertainOrder(sut);
      await sut.claimForReconciliation(DUE_NOW);

      // Act
      const second = await sut.claimForReconciliation(DUE_NOW);

      // Assert
      expect(second).toEqual([]);
    });

    it('renews a lease only while it is the one the claim wrote', async () => {
      // Arrange: the lease expires at once, and a second cycle takes the order.
      const { sut } = makeSut();
      await placeUncertainOrder(sut);
      const [first] = await sut.claimForReconciliation({ ...DUE_NOW, leaseMs: 0 });
      const [second] = await sut.claimForReconciliation(DUE_NOW);

      // Act
      const lost = await sut.renewReconciliationLease(first?.orderId ?? '', first?.leaseToken ?? '', 60_000);
      const held = await sut.renewReconciliationLease(
        second?.orderId ?? '',
        second?.leaseToken ?? '',
        60_000,
      );

      // Assert
      expect(lost).toBe(false);
      expect(held).toBe(true);
    });

    it('does not renew the lease of an order already settled', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);
      const [candidate] = await sut.claimForReconciliation(DUE_NOW);
      await sut.resolveInvoiced(orderId, 'nf-1');

      // Act
      const renewed = await sut.renewReconciliationLease(orderId, candidate?.leaseToken ?? '', 60_000);

      // Assert
      expect(renewed).toBe(false);
    });

    it('takes an order scheduled for later only when told to ignore the schedule', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);
      await sut.scheduleReconciliation(orderId, { attempts: 1, delayMs: 60_000, reason: 'lookup_timeout' });

      // Act
      const scheduled = await sut.claimForReconciliation(DUE_NOW);
      const forced = await sut.claimForReconciliation({ ...DUE_NOW, ignoreSchedule: true });

      // Assert
      expect(scheduled).toEqual([]);
      expect(forced.map((candidate) => candidate.orderId)).toEqual([orderId]);
    });

    it('moves a PENDING order to RECONCILING when scheduling the next attempt', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);

      // Act
      const changed = await sut.scheduleReconciliation(orderId, {
        attempts: 1,
        delayMs: 1_000,
        reason: 'invoice_timeout',
      });

      // Assert
      expect(changed).toBe(true);
      expect(await orderRow(orderId)).toMatchObject({
        status: 'RECONCILING',
        reconciliationAttempts: 1,
        statusReason: 'invoice_timeout',
      });
    });

    it('does not resolve an order that is already final', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);
      await sut.markInvoiced(orderId, 'nf-1');

      // Act
      const changed = await sut.resolveFailed(orderId, 'reconciliation_exhausted');

      // Assert
      expect(changed).toBe(false);
      expect(await orderRow(orderId)).toMatchObject({ status: 'INVOICED', invoiceId: 'nf-1' });
    });
  });

  describe('happy path', () => {
    it('takes a settled uncertain order with its items, total and attempts', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);
      await sut.markReconciling(orderId, 'timeout');

      // Act
      const candidates = await sut.claimForReconciliation(DUE_NOW);

      // Assert
      expect(candidates).toEqual([
        {
          orderId,
          status: 'RECONCILING',
          attempts: 0,
          totalCents: 3000,
          currency: 'BRL',
          items: ITEMS,
          leaseToken: expect.any(String),
        },
      ]);
    });

    it('resolves an uncertain order to INVOICED with the invoice found', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);
      await sut.markReconciling(orderId, 'timeout');

      // Act
      const changed = await sut.resolveInvoiced(orderId, 'nf-encontrada');

      // Assert
      expect(changed).toBe(true);
      expect(await orderRow(orderId)).toMatchObject({
        status: 'INVOICED',
        invoiceId: 'nf-encontrada',
        statusReason: null,
      });
    });

    it('releases the reservation and leaves on_hand to the sync when resolving to INVOICED', async () => {
      // Arrange
      const { sut } = makeSut();
      const orderId = await placeUncertainOrder(sut);

      // Act
      await sut.resolveInvoiced(orderId, 'nf-encontrada');

      // Assert
      const rows = await database.db
        .select({
          productId: productStock.productId,
          onHand: productStock.onHand,
          reserved: productStock.reserved,
        })
        .from(productStock)
        .orderBy(productStock.productId);
      expect(rows).toEqual([
        { productId: 'a', onHand: 100, reserved: 0 },
        { productId: 'b', onHand: 100, reserved: 0 },
      ]);
    });
  });
});

/**
 * PGlite serves one connection at a time, so there the test proves the rule. Real concurrency is proven
 * on PostgreSQL (`TEST_DATABASE_URL`).
 */
const backends = [
  { name: 'PGlite', url: undefined },
  ...(process.env.TEST_DATABASE_URL ? [{ name: 'PostgreSQL', url: process.env.TEST_DATABASE_URL }] : []),
];

describe.each(backends)('reconciliation under concurrency ($name)', ({ url }) => {
  let database: Database;

  beforeEach(async () => {
    // A fresh database per test on PostgreSQL: other test files run in parallel on the same server.
    database = url ? await createPostgresTestDatabase(url, { poolMax: 20 }) : await createTestDatabase();
    await seed(database);
  });
  afterEach(() => database.close());

  const makeSut = () => ({ sut: new DrizzleOrderRepository(database.db) });

  const availableOf = async (productId: string) => {
    const [row] = await database.db
      .select({ available: sellableStock })
      .from(productStock)
      .where(eq(productStock.productId, productId));
    return row?.available;
  };

  it('never hands the same order to two simultaneous claims', async () => {
    // Arrange
    const { sut } = makeSut();
    const orderIds = await Promise.all(Array.from({ length: 6 }, () => placeUncertainOrder(sut)));

    // Act
    const claims = await Promise.all(
      Array.from({ length: 4 }, () => sut.claimForReconciliation({ ...DUE_NOW, limit: 3 })),
    );

    // Assert
    const taken = claims.flat().map((candidate) => candidate.orderId);
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken.sort()).toEqual(orderIds.sort());
  });

  it('returns the stock once for two simultaneous resolveFailed calls', async () => {
    // Arrange
    const { sut } = makeSut();
    const orderId = await placeUncertainOrder(sut);

    // Act
    const results = await Promise.all([
      sut.resolveFailed(orderId, 'reconciliation_exhausted'),
      sut.resolveFailed(orderId, 'reconciliation_exhausted'),
    ]);

    // Assert
    expect(results.sort()).toEqual([false, true]);
    expect(await availableOf('a')).toBe(100);
    expect(await availableOf('b')).toBe(100);
  });
});
