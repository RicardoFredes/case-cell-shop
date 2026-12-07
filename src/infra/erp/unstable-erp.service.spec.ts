import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import type { ErpService } from './erp.service.js';
import { ErpHeldCalls } from './erp-held-calls.js';
import { ErpUnavailableError } from './errors.js';
import {
  ErpFaultSettings,
  type ErpFaults,
  HEALTHY_ERP_FAULTS,
  UnstableErpService,
} from './unstable-erp.service.js';

const PAGE = { page: 1, limit: 20 };
const CATALOG = { items: [], totalItems: 0 };

type SutTypes = {
  sut: UnstableErpService;
  listProducts: ReturnType<typeof vi.fn<ErpService['listProducts']>>;
  createInvoice: ReturnType<typeof vi.fn<ErpService['createInvoice']>>;
  heldCalls: ErpHeldCalls;
  sleep: ReturnType<typeof vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
};

/** `draws` are the values `random()` returns, in order (jitter first, when there is jitter, then the fault). */
const makeSut = (faults: Partial<ErpFaults> = {}, draws: number[] = [0.99]): SutTypes => {
  const { logger, lines } = createTestLogger();
  const settings = new ErpFaultSettings({ logger });
  settings.update({ ...HEALTHY_ERP_FAULTS, ...faults });
  const listProducts = vi.fn<ErpService['listProducts']>().mockResolvedValue(CATALOG);
  const createInvoice = vi.fn<ErpService['createInvoice']>().mockResolvedValue({ invoiceId: 'nf-1' });
  const inner: ErpService = {
    listProducts,
    listProductsUpdatedSince: vi.fn(),
    getProductsByIds: vi.fn(),
    createInvoice,
    findInvoiceByOrderId: vi.fn(),
  };
  const heldCalls = new ErpHeldCalls({ logger });
  const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>().mockResolvedValue(undefined);
  const random = vi.fn<() => number>();
  for (const draw of draws) random.mockReturnValueOnce(draw);
  const sut = new UnstableErpService({ inner, faults: settings, heldCalls, logger, random, sleep });
  return { sut, listProducts, createInvoice, heldCalls, sleep, lines };
};

describe('UnstableErpService', () => {
  describe('dependency failures', () => {
    it('rejects with ErpUnavailableError without calling the ERP when the draw falls in failureRate', async () => {
      // Arrange
      const { sut, listProducts, lines } = makeSut({ failureRate: 0.5 }, [0.4]);

      // Act
      const promise = sut.listProducts(PAGE);

      // Assert
      await expect(promise).rejects.toBeInstanceOf(ErpUnavailableError);
      expect(listProducts).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'erp.fault_injected', operation: 'listProducts', fault: 'failure' }),
      );
    });

    it('never answers when the draw falls in hangRate, ending only when the signal aborts', async () => {
      // Arrange
      const { sut, listProducts } = makeSut({ failureRate: 0.2, hangRate: 0.5 }, [0.5]);
      const controller = new AbortController();
      const promise = sut.listProducts(PAGE, { signal: controller.signal });

      // Act
      controller.abort(new Error('timeout do chamador'));

      // Assert
      await expect(promise).rejects.toThrow('timeout do chamador');
      expect(listProducts).not.toHaveBeenCalled();
    });

    it('calls the ERP once and then never answers when the draw falls in lostResponseRate', async () => {
      // Arrange
      const { sut, listProducts } = makeSut({ lostResponseRate: 1 }, [0.1]);
      const controller = new AbortController();
      const promise = sut.listProducts(PAGE, { signal: controller.signal });
      await vi.waitFor(() => expect(listProducts).toHaveBeenCalledTimes(1));

      // Act
      controller.abort(new Error('timeout do chamador'));

      // Assert
      await expect(promise).rejects.toThrow('timeout do chamador');
      expect(listProducts).toHaveBeenCalledTimes(1);
    });

    it('holds the call with its orderId and, released after the timeout, runs it without the aborted signal', async () => {
      // Arrange
      const { sut, createInvoice, heldCalls } = makeSut({ lostResponseRate: 0.2, holdRate: 0.5 }, [0.5]);
      const request = { orderId: 'pedido-1', items: [], totalCents: 0, currency: 'BRL' as const };
      const controller = new AbortController();
      const promise = sut.createInvoice(request, { signal: controller.signal });
      const [held] = heldCalls.list();
      controller.abort(new Error('timeout do chamador'));
      await expect(promise).rejects.toThrow('timeout do chamador');

      // Act
      await heldCalls.release(held?.id ?? '', 'answer');

      // Assert
      expect(held).toMatchObject({ operation: 'createInvoice', orderId: 'pedido-1' });
      expect(createInvoice).toHaveBeenCalledExactlyOnceWith(request, undefined);
    });
  });

  describe('edge cases', () => {
    it('passes an operation outside `operations` straight through, without latency or faults', async () => {
      // Arrange
      const { sut, listProducts, sleep } = makeSut({
        latencyMs: 500,
        failureRate: 1,
        operations: ['createInvoice'],
      });

      // Act
      const result = await sut.listProducts(PAGE);

      // Assert
      expect(result).toEqual(CATALOG);
      expect(sleep).not.toHaveBeenCalled();
      expect(listProducts).toHaveBeenCalledTimes(1);
    });

    it('rejects at once when the signal aborts during the latency, without calling the ERP', async () => {
      // Arrange: real sleep, so the abort must cancel a real 60 s timer.
      const { logger } = createTestLogger();
      const settings = new ErpFaultSettings({ logger });
      settings.update({ ...HEALTHY_ERP_FAULTS, latencyMs: 60_000 });
      const listProducts = vi.fn<ErpService['listProducts']>().mockResolvedValue(CATALOG);
      const sut = new UnstableErpService({
        heldCalls: new ErpHeldCalls({ logger }),
        inner: {
          listProducts,
          listProductsUpdatedSince: vi.fn(),
          getProductsByIds: vi.fn(),
          createInvoice: vi.fn(),
          findInvoiceByOrderId: vi.fn(),
        },
        faults: settings,
        logger,
      });
      const controller = new AbortController();
      const promise = sut.listProducts(PAGE, { signal: controller.signal });

      // Act
      controller.abort();

      // Assert
      await expect(promise).rejects.toThrow();
      expect(listProducts).not.toHaveBeenCalled();
    });
  });

  describe('happy path', () => {
    it('answers with the ERP response after the latency plus jitter when no fault is drawn', async () => {
      // Arrange
      const { sut, listProducts, sleep } = makeSut({ latencyMs: 800, latencyJitterMs: 400 }, [0.5, 0.99]);

      // Act
      const result = await sut.listProducts(PAGE);

      // Assert
      expect(result).toEqual(CATALOG);
      expect(sleep).toHaveBeenCalledWith(1_000, undefined);
      expect(listProducts).toHaveBeenCalledTimes(1);
    });
  });
});
