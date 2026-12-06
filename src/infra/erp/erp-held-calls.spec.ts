import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ErpHeldCallInvalidOutcomeError,
  ErpHeldCallNotFoundError,
  ErpHeldCalls,
  type HeldCallOutcome,
} from './erp-held-calls.js';
import { ErpInvoiceRejectedError, ErpUnavailableError } from './errors.js';
import type { ErpOperation } from './unstable-erp.service.js';

const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const CALL_ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const HELD_AT = '2026-12-06T12:00:00.000Z';

type SutTypes = {
  sut: ErpHeldCalls;
  execute: ReturnType<typeof vi.fn<() => Promise<{ invoiceId: string }>>>;
  lines: ReturnType<typeof createTestLogger>['lines'];
};

const makeSut = (): SutTypes => {
  const { logger, lines } = createTestLogger();
  const sut = new ErpHeldCalls({ logger, now: () => new Date(HELD_AT), newId: () => CALL_ID });
  const execute = vi.fn<() => Promise<{ invoiceId: string }>>().mockResolvedValue({ invoiceId: 'nf-1' });
  return { sut, execute, lines };
};

/** Holds a call and keeps its promise observed, so a rejection the test expects is never unhandled. */
const holdCall = (
  { sut, execute }: SutTypes,
  { operation = 'createInvoice', signal }: { operation?: ErpOperation; signal?: AbortSignal } = {},
) => {
  const promise = sut.hold(operation, ORDER_ID, signal, execute);
  promise.catch(() => {});
  return promise;
};

describe('ErpHeldCalls', () => {
  describe('invalid input', () => {
    it('fails to release an id that is not held', async () => {
      // Arrange
      const { sut } = makeSut();

      // Act
      const release = sut.release(CALL_ID, 'answer');

      // Assert
      await expect(release).rejects.toBeInstanceOf(ErpHeldCallNotFoundError);
    });

    it('fails to release the same call twice', async () => {
      // Arrange
      const deps = makeSut();
      holdCall(deps);
      await deps.sut.release(CALL_ID, 'fail');

      // Act
      const again = deps.sut.release(CALL_ID, 'answer');

      // Assert
      await expect(again).rejects.toBeInstanceOf(ErpHeldCallNotFoundError);
    });

    it('fails to reject a call that is not createInvoice, and keeps it held', async () => {
      // Arrange
      const deps = makeSut();
      holdCall(deps, { operation: 'findInvoiceByOrderId' });

      // Act
      const release = deps.sut.release(CALL_ID, 'reject');

      // Assert
      await expect(release).rejects.toBeInstanceOf(ErpHeldCallInvalidOutcomeError);
      expect(deps.sut.list()).toHaveLength(1);
    });
  });

  describe('business rules', () => {
    it('does not run the call while it is held', () => {
      // Arrange
      const deps = makeSut();

      // Act
      holdCall(deps);

      // Assert
      expect(deps.execute).not.toHaveBeenCalled();
      expect(deps.sut.list()).toEqual([
        { id: CALL_ID, operation: 'createInvoice', orderId: ORDER_ID, heldAt: HELD_AT, callerWaiting: true },
      ]);
    });

    it('rejects the caller when its signal aborts and keeps the call held', async () => {
      // Arrange
      const deps = makeSut();
      const controller = new AbortController();
      const promise = holdCall(deps, { signal: controller.signal });

      // Act
      controller.abort(new Error('timeout do chamador'));

      // Assert
      await expect(promise).rejects.toThrow('timeout do chamador');
      expect(deps.sut.list()).toEqual([expect.objectContaining({ id: CALL_ID, callerWaiting: false })]);
    });

    it('runs the call once on answer after the caller gave up, and logs that no one was waiting', async () => {
      // Arrange
      const deps = makeSut();
      const controller = new AbortController();
      holdCall(deps, { signal: controller.signal });
      controller.abort(new Error('timeout do chamador'));

      // Act
      const released = await deps.sut.release(CALL_ID, 'answer');

      // Assert
      expect(deps.execute).toHaveBeenCalledTimes(1);
      expect(released.callerWaiting).toBe(false);
      expect(deps.sut.list()).toEqual([]);
      expect(deps.lines).toContainEqual(
        expect.objectContaining({ event: 'erp.held_call_released', outcome: 'answer', callerWaiting: false }),
      );
    });
  });

  describe('happy path', () => {
    it.each<{ outcome: HeldCallOutcome; result: unknown; executed: number }>([
      { outcome: 'answer', result: { invoiceId: 'nf-1' }, executed: 1 },
      { outcome: 'reject', result: expect.any(ErpInvoiceRejectedError), executed: 0 },
      { outcome: 'fail', result: expect.any(ErpUnavailableError), executed: 0 },
    ])('delivers $outcome to the waiting caller', async ({ outcome, result, executed }) => {
      // Arrange
      const deps = makeSut();
      const promise = holdCall(deps).then(
        (value) => value,
        (err: unknown) => err,
      );

      // Act
      await deps.sut.release(CALL_ID, outcome);

      // Assert
      expect(await promise).toEqual(result);
      expect(deps.execute).toHaveBeenCalledTimes(executed);
    });
  });
});
