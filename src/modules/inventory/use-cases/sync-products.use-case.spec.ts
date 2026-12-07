import { makeErpProduct } from '@test/helpers/erp-product.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import type { ErpProduct, ErpService } from '@/infra/erp/index.js';
import type { ProductMirror } from '@/modules/inventory/repositories/stock.repository.js';
import { TimeoutError } from '@/shared/async/with-timeout.js';
import { SyncProductsUseCase } from './sync-products.use-case.js';

const LATEST = '2026-12-07T12:00:00.000Z';
const OVERLAP_MS = 60_000;
const TOLERANCE_MS = 900_000;
const BATCH_SIZE = 2;
const MAX_PAGES = 3;

const makeProducts = (...ids: string[]): ErpProduct[] =>
  ids.map((id) => makeErpProduct({ id, updatedAt: LATEST }));

type SutTypes = {
  sut: SyncProductsUseCase;
  listProductsUpdatedSince: ReturnType<typeof vi.fn<ErpService['listProductsUpdatedSince']>>;
  applyErpProducts: ReturnType<typeof vi.fn<ProductMirror['applyErpProducts']>>;
  latestErpUpdatedAt: ReturnType<typeof vi.fn<ProductMirror['latestErpUpdatedAt']>>;
  markSynced: ReturnType<typeof vi.fn<ProductMirror['markSynced']>>;
  syncAgeMs: ReturnType<typeof vi.fn<ProductMirror['syncAgeMs']>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
  metric: ReturnType<typeof createTestTelemetry>['metric'];
};

/** By default a mirror already synced a moment ago and an ERP with one incomplete page to read. */
const makeSut = (): SutTypes => {
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const listProductsUpdatedSince = vi
    .fn<ErpService['listProductsUpdatedSince']>()
    .mockResolvedValue(makeProducts('a'));
  const applyErpProducts = vi
    .fn<ProductMirror['applyErpProducts']>()
    .mockImplementation(async (products) => ({ applied: products.length, oversold: [] }));
  const latestErpUpdatedAt = vi.fn<ProductMirror['latestErpUpdatedAt']>().mockResolvedValue(LATEST);
  const markSynced = vi.fn<ProductMirror['markSynced']>().mockResolvedValue(undefined);
  const syncAgeMs = vi.fn<ProductMirror['syncAgeMs']>().mockResolvedValue(1_000);
  const sut = new SyncProductsUseCase({
    erp: { listProductsUpdatedSince },
    mirror: { applyErpProducts, latestErpUpdatedAt, markSynced, syncAgeMs },
    logger,
    timeoutMs: 1_000,
    batchSize: BATCH_SIZE,
    maxPages: MAX_PAGES,
    overlapMs: OVERLAP_MS,
    outageToleranceMs: TOLERANCE_MS,
    meter: telemetry.meter,
  });
  return {
    sut,
    listProductsUpdatedSince,
    applyErpProducts,
    latestErpUpdatedAt,
    markSynced,
    syncAgeMs,
    lines,
    metric,
  };
};

describe('SyncProductsUseCase', () => {
  describe('dependency failures', () => {
    it('keeps the pages already applied and does not mark the sync when the ERP fails midway', async () => {
      // Arrange
      const { sut, listProductsUpdatedSince, applyErpProducts, markSynced, lines, metric } = makeSut();
      listProductsUpdatedSince
        .mockResolvedValueOnce(makeProducts('a', 'b'))
        .mockRejectedValueOnce(new Error('ERP fora'));

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(summary).toEqual({ applied: 2, pages: 1 });
      expect(applyErpProducts).toHaveBeenCalledTimes(1);
      expect(markSynced).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'products.sync_failed', reason: 'error' }),
      );
      expect(await metric('products_sync_failures_total', { reason: 'error' })).toBe(1);
    });

    it('reports a timeout as the reason when the ERP does not answer in time', async () => {
      // Arrange
      const { sut, listProductsUpdatedSince, lines } = makeSut();
      listProductsUpdatedSince.mockRejectedValue(new TimeoutError('erp.listProductsUpdatedSince', 1_000));

      // Act
      await sut.runOnce();

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'products.sync_failed', reason: 'timeout' }),
      );
    });

    it.each([
      ['the last successful sync is older than the outage tolerance', TOLERANCE_MS + 1_000, 901],
      ['no sync ever succeeded', null, null],
    ])('logs products.sync_stalled as an error when the ERP fails and %s', async (_, ageMs, ageSeconds) => {
      // Arrange
      const { sut, listProductsUpdatedSince, syncAgeMs, lines } = makeSut();
      listProductsUpdatedSince.mockRejectedValue(new Error('ERP fora'));
      syncAgeMs.mockResolvedValue(ageMs);

      // Act
      await sut.runOnce();

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'products.sync_stalled', ageSeconds }),
      );
    });

    it('does not log products.sync_stalled while the last successful sync is within the tolerance', async () => {
      // Arrange
      const { sut, listProductsUpdatedSince, lines } = makeSut();
      listProductsUpdatedSince.mockRejectedValue(new Error('ERP fora'));

      // Act
      await sut.runOnce();

      // Assert
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'products.sync_stalled' }));
    });
  });

  describe('edge cases', () => {
    it('stops at the page limit and leaves the rest to the next cycle', async () => {
      // Arrange
      const { sut, listProductsUpdatedSince, markSynced } = makeSut();
      listProductsUpdatedSince.mockResolvedValue(makeProducts('a', 'b'));

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(summary.pages).toBe(MAX_PAGES);
      expect(listProductsUpdatedSince).toHaveBeenCalledTimes(MAX_PAGES);
      expect(markSynced).toHaveBeenCalledTimes(1);
    });

    it('reads the whole catalog when the mirror is empty', async () => {
      // Arrange
      const { sut, latestErpUpdatedAt, listProductsUpdatedSince } = makeSut();
      latestErpUpdatedAt.mockResolvedValue(null);

      // Act
      await sut.runOnce();

      // Assert
      expect(listProductsUpdatedSince).toHaveBeenCalledWith(
        { since: null, afterId: undefined, limit: BATCH_SIZE },
        expect.anything(),
      );
    });

    it('starts from the newest ERP timestamp in the mirror minus the overlap', async () => {
      // Arrange
      const { sut, listProductsUpdatedSince } = makeSut();

      // Act
      await sut.runOnce();

      // Assert
      expect(listProductsUpdatedSince).toHaveBeenCalledWith(
        { since: '2026-12-07T11:59:00.000Z', afterId: undefined, limit: BATCH_SIZE },
        expect.anything(),
      );
    });

    it('logs stock.oversold with the products the mirror reported', async () => {
      // Arrange
      const { sut, applyErpProducts, lines } = makeSut();
      applyErpProducts.mockResolvedValue({ applied: 1, oversold: ['a'] });

      // Act
      await sut.runOnce();

      // Assert
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'warn', event: 'stock.oversold', productIds: ['a'] }),
      );
    });

    it('logs nothing and still marks the sync when the ERP changed nothing', async () => {
      // Arrange
      const { sut, listProductsUpdatedSince, markSynced, lines } = makeSut();
      listProductsUpdatedSince.mockResolvedValue([]);

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(summary).toEqual({ applied: 0, pages: 1 });
      expect(markSynced).toHaveBeenCalledTimes(1);
      expect(lines).not.toContainEqual(expect.objectContaining({ event: 'products.synced' }));
    });
  });

  describe('happy path', () => {
    it('applies every page up to the incomplete one, resuming each page after the last product read', async () => {
      // Arrange
      const { sut, listProductsUpdatedSince, applyErpProducts, markSynced, lines, metric } = makeSut();
      listProductsUpdatedSince
        .mockResolvedValueOnce(makeProducts('a', 'b'))
        .mockResolvedValueOnce(makeProducts('c'));

      // Act
      const summary = await sut.runOnce();

      // Assert
      expect(summary).toEqual({ applied: 3, pages: 2 });
      expect(listProductsUpdatedSince).toHaveBeenLastCalledWith(
        { since: LATEST, afterId: 'b', limit: BATCH_SIZE },
        expect.anything(),
      );
      expect(applyErpProducts).toHaveBeenCalledTimes(2);
      expect(markSynced).toHaveBeenCalledTimes(1);
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'info', event: 'products.synced', applied: 3, pages: 2 }),
      );
      expect(await metric('products_sync_applied_total')).toBe(3);
    });
  });
});
