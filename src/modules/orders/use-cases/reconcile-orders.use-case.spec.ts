import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import { ERP_REJECTED_REASON, ErpInvoiceRejectedError, type ErpService } from '@/infra/erp/index.js';
import type {
  OrderRepository,
  ReconciliationCandidate,
} from '@/modules/orders/repositories/order.repository.js';
import { TimeoutError } from '@/shared/async/with-timeout.js';
import { ReconcileOrdersUseCase } from './reconcile-orders.use-case.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_ORDER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SETTLE_MS = 30_000;
const MAX_ATTEMPTS = 5;

const makeCandidate = (overrides: Partial<ReconciliationCandidate> = {}): ReconciliationCandidate => ({
  orderId: ORDER_ID,
  status: 'RECONCILING',
  attempts: 0,
  totalCents: 9980,
  currency: 'BRL',
  items: [{ productId: 'a', quantity: 2, unitPriceCents: 4990 }],
  leaseToken: 'lease-1',
  ...overrides,
});

type SutTypes = {
  sut: ReconcileOrdersUseCase;
  claimForReconciliation: ReturnType<typeof vi.fn<OrderRepository['claimForReconciliation']>>;
  renewReconciliationLease: ReturnType<typeof vi.fn<OrderRepository['renewReconciliationLease']>>;
  reclaimInvoicing: ReturnType<typeof vi.fn<OrderRepository['reclaimInvoicing']>>;
  resolveInvoiced: ReturnType<typeof vi.fn<OrderRepository['resolveInvoiced']>>;
  resolveFailed: ReturnType<typeof vi.fn<OrderRepository['resolveFailed']>>;
  scheduleReconciliation: ReturnType<typeof vi.fn<OrderRepository['scheduleReconciliation']>>;
  findInvoiceByOrderId: ReturnType<typeof vi.fn<ErpService['findInvoiceByOrderId']>>;
  createInvoice: ReturnType<typeof vi.fn<ErpService['createInvoice']>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
  metric: ReturnType<typeof createTestTelemetry>['metric'];
};

/** By default one uncertain order, with no invoice in the ERP, which issues one when asked. */
const makeSut = (candidates: ReconciliationCandidate[] = [makeCandidate()]): SutTypes => {
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const claimForReconciliation = vi
    .fn<OrderRepository['claimForReconciliation']>()
    .mockResolvedValue(candidates);
  const renewReconciliationLease = vi
    .fn<OrderRepository['renewReconciliationLease']>()
    .mockResolvedValue(true);
  const reclaimInvoicing = vi.fn<OrderRepository['reclaimInvoicing']>().mockResolvedValue(true);
  const resolveInvoiced = vi.fn<OrderRepository['resolveInvoiced']>().mockResolvedValue(true);
  const resolveFailed = vi.fn<OrderRepository['resolveFailed']>().mockResolvedValue(true);
  const scheduleReconciliation = vi.fn<OrderRepository['scheduleReconciliation']>().mockResolvedValue(true);
  const findInvoiceByOrderId = vi.fn<ErpService['findInvoiceByOrderId']>().mockResolvedValue(null);
  const createInvoice = vi.fn<ErpService['createInvoice']>().mockResolvedValue({ invoiceId: 'nf-nova' });
  const sut = new ReconcileOrdersUseCase({
    orders: {
      claimForReconciliation,
      renewReconciliationLease,
      reclaimInvoicing,
      resolveInvoiced,
      resolveFailed,
      scheduleReconciliation,
    },
    erp: { findInvoiceByOrderId, createInvoice },
    logger,
    lookupTimeoutMs: 1_000,
    invoiceTimeoutMs: 1_000,
    settleMs: SETTLE_MS,
    batchSize: 20,
    maxAttempts: MAX_ATTEMPTS,
    retry: { baseMs: 30_000, maxMs: 600_000 },
    // Jitter at the top of the range: the delay is the backoff ceiling.
    random: () => 0.999_999,
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  return {
    sut,
    claimForReconciliation,
    renewReconciliationLease,
    reclaimInvoicing,
    resolveInvoiced,
    resolveFailed,
    scheduleReconciliation,
    findInvoiceByOrderId,
    createInvoice,
    lines,
    metric,
  };
};

describe('ReconcileOrdersUseCase', () => {
  describe('business rules', () => {
    it('fails the order and returns the stock when the ERP rejects the new invoice', async () => {
      // Arrange
      const { sut, createInvoice, resolveFailed, resolveInvoiced } = makeSut();
      createInvoice.mockRejectedValue(new ErpInvoiceRejectedError('produto x não cadastrado'));

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(resolveFailed).toHaveBeenCalledWith(ORDER_ID, ERP_REJECTED_REASON);
      expect(resolveInvoiced).not.toHaveBeenCalled();
      expect(summary.failed).toBe(1);
    });

    it('fails the order on the last attempt when the ERP confirms there is no invoice', async () => {
      // Arrange
      const { sut, createInvoice, resolveFailed, lines } = makeSut([
        makeCandidate({ attempts: MAX_ATTEMPTS - 1 }),
      ]);

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(resolveFailed).toHaveBeenCalledWith(ORDER_ID, 'reconciliation_exhausted');
      expect(createInvoice).not.toHaveBeenCalled();
      expect(summary.failed).toBe(1);
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'order.reconciled', outcome: 'failed', attempt: MAX_ATTEMPTS }),
      );
    });

    it('leaves the order to operations when the last attempt gets no answer from the ERP', async () => {
      // Arrange
      const { sut, findInvoiceByOrderId, resolveFailed, scheduleReconciliation, lines } = makeSut([
        makeCandidate({ attempts: MAX_ATTEMPTS - 1 }),
      ]);
      findInvoiceByOrderId.mockRejectedValue(new Error('ERP fora'));

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(resolveFailed).not.toHaveBeenCalled();
      expect(scheduleReconciliation).toHaveBeenCalledWith(
        ORDER_ID,
        expect.objectContaining({ attempts: MAX_ATTEMPTS }),
      );
      expect(summary.exhausted).toBe(1);
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'order.reconciliation_exhausted', orderId: ORDER_ID }),
      );
    });
  });

  describe('dependency failures', () => {
    it('decides nothing and schedules a later attempt when the lookup times out', async () => {
      // Arrange
      const {
        sut,
        findInvoiceByOrderId,
        createInvoice,
        resolveInvoiced,
        resolveFailed,
        scheduleReconciliation,
      } = makeSut();
      findInvoiceByOrderId.mockRejectedValue(new TimeoutError('erp.findInvoiceByOrderId', 1_000));

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(createInvoice).not.toHaveBeenCalled();
      expect(resolveInvoiced).not.toHaveBeenCalled();
      expect(resolveFailed).not.toHaveBeenCalled();
      expect(scheduleReconciliation).toHaveBeenCalledWith(ORDER_ID, {
        attempts: 1,
        // The backoff ceiling of the first attempt is the settle window itself: the window wins.
        delayMs: SETTLE_MS,
        reason: 'lookup_timeout',
      });
      expect(summary.retried).toBe(1);
    });

    it('keeps the order RECONCILING, never FAILED, when the new invoice times out', async () => {
      // Arrange
      const { sut, createInvoice, resolveFailed, scheduleReconciliation } = makeSut([
        makeCandidate({ attempts: 2 }),
      ]);
      createInvoice.mockRejectedValue(new TimeoutError('erp.createInvoice', 1_000));

      // Act
      await sut.runOnce();

      // Assert
      expect(resolveFailed).not.toHaveBeenCalled();
      // Third attempt: the backoff ceiling (120 s) is past the settle window.
      expect(scheduleReconciliation).toHaveBeenCalledWith(ORDER_ID, {
        attempts: 3,
        delayMs: 119_999,
        reason: 'invoice_timeout',
      });
    });

    it('goes on with the next order when one fails to be written', async () => {
      // Arrange
      const { sut, resolveInvoiced, findInvoiceByOrderId, lines } = makeSut([
        makeCandidate(),
        makeCandidate({ orderId: OTHER_ORDER_ID }),
      ]);
      findInvoiceByOrderId.mockResolvedValue({ invoiceId: 'nf-existente' });
      resolveInvoiced.mockRejectedValueOnce(new Error('banco fora'));

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(resolveInvoiced).toHaveBeenCalledWith(OTHER_ORDER_ID, 'nf-existente');
      expect(summary.invoiced).toBe(1);
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'reconciliation.order_failed', orderId: ORDER_ID }),
      );
    });
  });

  describe('edge cases', () => {
    it('leaves an order to the cycle that took over its lease, without calling the ERP', async () => {
      // Arrange
      const { sut, renewReconciliationLease, findInvoiceByOrderId, createInvoice } = makeSut([
        makeCandidate(),
        makeCandidate({ orderId: OTHER_ORDER_ID, leaseToken: 'lease-2' }),
      ]);
      renewReconciliationLease.mockResolvedValueOnce(false);

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(renewReconciliationLease).toHaveBeenCalledWith(ORDER_ID, 'lease-1', SETTLE_MS);
      expect(findInvoiceByOrderId).toHaveBeenCalledTimes(1);
      expect(findInvoiceByOrderId).toHaveBeenCalledWith(OTHER_ORDER_ID, expect.anything());
      expect(createInvoice).toHaveBeenCalledTimes(1);
      expect(summary.reinvoiced).toBe(1);
    });

    it('does not report the order as invoiced when the invoice it found changed nothing in the order', async () => {
      // Arrange
      const { sut, findInvoiceByOrderId, resolveInvoiced, lines, metric } = makeSut();
      findInvoiceByOrderId.mockResolvedValue({ invoiceId: 'nf-existente' });
      resolveInvoiced.mockResolvedValue(false);

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(summary.invoiced).toBe(0);
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'order.reconciled' }));
      expect(await metric('orders_reconciliation_outcomes_total', { outcome: 'invoiced' })).toBeUndefined();
    });

    it('flags the invoice it just issued for an order another flow had already settled', async () => {
      // Arrange
      const { sut, resolveInvoiced, lines } = makeSut();
      resolveInvoiced.mockResolvedValue(false);

      // Act
      const summary = await sut.runOnce();

      // Assert: the ERP now holds an invoice (and a stock decrease) the order does not point to.
      expect(summary.reinvoiced).toBe(0);
      expect(lines).toContainEqual(
        expect.objectContaining({
          level: 'error',
          event: 'reconciliation.duplicate_invoice',
          orderId: ORDER_ID,
          invoiceId: 'nf-nova',
        }),
      );
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'order.reconciled' }));
    });

    it('does not call the ERP to invoice when the order is no longer uncertain', async () => {
      // Arrange
      const { sut, reclaimInvoicing, createInvoice } = makeSut();
      reclaimInvoicing.mockResolvedValue(false);

      // Act
      await sut.runOnce();

      // Assert
      expect(createInvoice).not.toHaveBeenCalled();
    });

    it('ignores the settle window and the schedule when asked to', async () => {
      // Arrange
      const { sut, claimForReconciliation } = makeSut([]);

      // Act
      await sut.runOnce({ ignoreSchedule: true });

      // Assert
      expect(claimForReconciliation).toHaveBeenCalledWith(
        expect.objectContaining({ settleMs: 0, leaseMs: SETTLE_MS, ignoreSchedule: true }),
      );
    });
  });

  describe('happy path', () => {
    it('marks the order INVOICED with the invoice the ERP already had, without invoicing again', async () => {
      // Arrange
      const { sut, findInvoiceByOrderId, createInvoice, resolveInvoiced, lines } = makeSut();
      findInvoiceByOrderId.mockResolvedValue({ invoiceId: 'nf-existente' });

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(resolveInvoiced).toHaveBeenCalledWith(ORDER_ID, 'nf-existente');
      expect(createInvoice).not.toHaveBeenCalled();
      expect(summary).toEqual({ invoiced: 1, reinvoiced: 0, failed: 0, retried: 0, exhausted: 0 });
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'order.reconciled', outcome: 'found_invoice', orderId: ORDER_ID }),
      );
    });

    it('invoices again under a fresh claim when the ERP has no invoice', async () => {
      // Arrange
      const { sut, reclaimInvoicing, createInvoice, resolveInvoiced } = makeSut();

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(reclaimInvoicing.mock.invocationCallOrder[0]).toBeLessThan(
        createInvoice.mock.invocationCallOrder[0] ?? 0,
      );
      expect(createInvoice).toHaveBeenCalledWith(
        { orderId: ORDER_ID, items: makeCandidate().items, totalCents: 9980, currency: 'BRL' },
        { signal: expect.any(AbortSignal) },
      );
      expect(resolveInvoiced).toHaveBeenCalledWith(ORDER_ID, 'nf-nova');
      expect(summary.reinvoiced).toBe(1);
    });
  });

  describe('metrics', () => {
    it('counts exhausted when the last attempt gets no answer from the ERP', async () => {
      // Arrange
      const { sut, findInvoiceByOrderId, metric } = makeSut([makeCandidate({ attempts: MAX_ATTEMPTS - 1 })]);
      findInvoiceByOrderId.mockRejectedValue(new Error('ERP fora'));

      // Act
      await sut.runOnce();

      // Assert
      expect(await metric('orders_reconciliation_outcomes_total', { outcome: 'exhausted' })).toBe(1);
    });

    it('counts reinvoiced when the ERP issues the invoice again', async () => {
      // Arrange
      const { sut, metric } = makeSut();

      // Act
      await sut.runOnce();

      // Assert
      expect(await metric('orders_reconciliation_outcomes_total', { outcome: 'reinvoiced' })).toBe(1);
    });
  });
});
