import { SpanStatusCode } from '@opentelemetry/api';
import { makeErpDouble } from '@test/helpers/erp.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it } from 'vitest';
import type { ErpService } from './erp.service.js';
import { ErpInvoiceRejectedError, ErpUnavailableError } from './errors.js';
import { ObservedErpService } from './observed-erp.service.js';

const REQUEST = {
  orderId: 'pedido-1',
  items: [{ productId: 'p1', quantity: 1, unitPriceCents: 1000 }],
  totalCents: 1000,
  currency: 'BRL' as const,
};

const makeSut = (overrides: Partial<ErpService> = {}) => {
  const { telemetry, spans, metric } = createTestTelemetry();
  const sut = new ObservedErpService({
    inner: makeErpDouble(overrides),
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  const calls = (operation: string, outcome: string) =>
    metric('erp_client_duration_count', { erp_operation: operation, outcome });
  return { sut, spans, calls, metric };
};

describe('ObservedErpService', () => {
  describe('dependency failures', () => {
    it('records a timeout when the caller aborts, even if the ERP never answers', async () => {
      // Arrange
      const { sut, spans, calls } = makeSut({ createInvoice: () => new Promise(() => {}) });
      const controller = new AbortController();

      // Act
      void sut.createInvoice(REQUEST, { signal: controller.signal });
      controller.abort(new Error('timeout do chamador'));

      // Assert
      expect(await calls('createInvoice', 'timeout')).toBe(1);
      expect(spans.getFinishedSpans()).toEqual([
        expect.objectContaining({
          name: 'erp.createInvoice',
          status: expect.objectContaining({ code: SpanStatusCode.ERROR }),
        }),
      ]);
    });

    it('records rejected and rethrows the same error when the ERP rejects the invoice', async () => {
      // Arrange
      const rejection = new ErpInvoiceRejectedError('total divergente');
      const { sut, calls } = makeSut({ createInvoice: () => Promise.reject(rejection) });

      // Act
      const result = sut.createInvoice(REQUEST);

      // Assert
      await expect(result).rejects.toBe(rejection);
      expect(await calls('createInvoice', 'rejected')).toBe(1);
    });

    it('records error and rethrows the same error on any other failure', async () => {
      // Arrange
      const failure = new ErpUnavailableError('createInvoice');
      const { sut, spans, calls } = makeSut({ findInvoiceByOrderId: () => Promise.reject(failure) });

      // Act
      const result = sut.findInvoiceByOrderId('pedido-1');

      // Assert
      await expect(result).rejects.toBe(failure);
      expect(await calls('findInvoiceByOrderId', 'error')).toBe(1);
      expect(spans.getFinishedSpans()[0]?.events).toEqual([expect.objectContaining({ name: 'exception' })]);
    });
  });

  describe('happy path', () => {
    it('records success with the operation and returns the ERP answer', async () => {
      // Arrange
      const { sut, spans, calls } = makeSut({ listProducts: async () => ({ items: [], totalItems: 7 }) });

      // Act
      const result = await sut.listProducts({ page: 1, limit: 10 });

      // Assert
      expect(result.totalItems).toBe(7);
      expect(await calls('listProducts', 'success')).toBe(1);
      expect(spans.getFinishedSpans()[0]?.attributes).toMatchObject({
        'erp.operation': 'listProducts',
        outcome: 'success',
      });
    });
  });

  describe('edge cases', () => {
    it('buckets the duration in seconds, so a fast call lands in the first bucket', async () => {
      // Arrange
      const { sut, metric } = makeSut();

      // Act
      await sut.listProducts({ page: 1, limit: 10 });

      // Assert
      expect(await metric('erp_client_duration_bucket', { le: '0.005' })).toBe(1);
    });
  });
});
