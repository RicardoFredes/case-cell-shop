import { createTestLogger } from '@test/helpers/logger.js';
import { createTestTelemetry } from '@test/helpers/telemetry.js';
import { describe, expect, it, vi } from 'vitest';
import type { DeadLetterStore } from './dead-letter.js';
import { type Delivery, DeliveryProcessor, type ProcessOptions } from './delivery.js';
import { NonRetryableMessageError } from './errors.js';
import type { MessageHandler, RetryPolicy } from './queue.js';

const RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 };

const makeDelivery = (attempt = 1): Delivery => ({
  message: { id: 'msg-1', type: 'order.placed', payload: { id: 'msg-1' }, correlationId: 'corr-1' },
  attempt,
});

const makeSut = () => {
  const { logger, lines } = createTestLogger();
  const { telemetry, metric } = createTestTelemetry();
  const save = vi.fn<DeadLetterStore['save']>().mockResolvedValue(undefined);
  const handler = vi.fn<MessageHandler>().mockResolvedValue(undefined);
  const scheduleRetry = vi.fn<ProcessOptions['scheduleRetry']>();
  // random 0.5: the delay is half the exponential ceiling (attempt 1 → 50 ms).
  const sut = new DeliveryProcessor({
    logger,
    retry: RETRY,
    deadLetters: { save },
    random: () => 0.5,
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  });
  return { sut, lines, metric, save, handler, scheduleRetry };
};

describe('DeliveryProcessor', () => {
  describe('business rules', () => {
    it('sends a NonRetryableMessageError straight to the DLQ, without a retry', async () => {
      // Arrange
      const { sut, save, handler, scheduleRetry } = makeSut();
      handler.mockRejectedValue(new NonRetryableMessageError('payload inválido'));

      // Act
      const result = await sut.process(makeDelivery(), { handler, scheduleRetry });

      // Assert
      expect(result).toEqual({ outcome: 'dead_lettered', saved: true });
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ reason: 'non_retryable', attempts: 1 }));
      expect(scheduleRetry).not.toHaveBeenCalled();
    });

    it('sends the message to the DLQ with max_attempts on the last attempt', async () => {
      // Arrange
      const { sut, save, handler, scheduleRetry } = makeSut();
      handler.mockRejectedValue(new Error('banco fora'));

      // Act
      const result = await sut.process(makeDelivery(RETRY.maxAttempts), { handler, scheduleRetry });

      // Assert
      expect(result).toEqual({ outcome: 'dead_lettered', saved: true });
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'max_attempts', attempts: 3, lastError: 'banco fora' }),
      );
      expect(scheduleRetry).not.toHaveBeenCalled();
    });

    it('schedules a retry with the backoff delay while attempts remain', async () => {
      // Arrange
      const { sut, save, handler, scheduleRetry, lines } = makeSut();
      const err = new Error('banco fora');
      handler.mockRejectedValue(err);

      // Act
      const result = await sut.process(makeDelivery(1), { handler, scheduleRetry });

      // Assert
      expect(result).toEqual({ outcome: 'retry_scheduled' });
      expect(scheduleRetry).toHaveBeenCalledWith(makeDelivery(1), 50, err);
      expect(save).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'queue.retry_scheduled', attempt: 1, delayMs: 50 }),
      );
    });
  });

  describe('dependency failures', () => {
    it('logs queue.dead_letter_failed and reports the message as not saved when the DLQ fails', async () => {
      // Arrange
      const { sut, save, handler, scheduleRetry, lines } = makeSut();
      handler.mockRejectedValue(new NonRetryableMessageError('payload inválido'));
      save.mockRejectedValue(new Error('banco fora'));

      // Act
      const result = await sut.process(makeDelivery(), { handler, scheduleRetry });

      // Assert
      expect(result).toEqual({ outcome: 'dead_lettered', saved: false });
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'queue.dead_letter_failed', message: makeDelivery().message }),
      );
    });

    it('rejects without counting an outcome when scheduling the retry fails', async () => {
      // Arrange
      const { sut, handler, scheduleRetry, metric } = makeSut();
      handler.mockRejectedValue(new Error('banco fora'));
      scheduleRetry.mockRejectedValue(new Error('broker fora'));

      // Act
      const promise = sut.process(makeDelivery(), { handler, scheduleRetry });

      // Assert
      await expect(promise).rejects.toThrow('broker fora');
      expect(await metric('queue_messages_total')).toBeUndefined();
    });
  });

  describe('happy path', () => {
    it('counts a processed delivery and schedules nothing', async () => {
      // Arrange
      const { sut, handler, scheduleRetry, save, metric } = makeSut();

      // Act
      const result = await sut.process(makeDelivery(), { handler, scheduleRetry });

      // Assert
      expect(result).toEqual({ outcome: 'processed' });
      expect(handler).toHaveBeenCalledWith(makeDelivery().message, { attempt: 1 });
      expect(scheduleRetry).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(
        await metric('queue_messages_total', { message_type: 'order.placed', outcome: 'processed' }),
      ).toBe(1);
    });
  });
});
