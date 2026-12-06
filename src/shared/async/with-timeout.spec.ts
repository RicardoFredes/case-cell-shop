import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimeoutError, withTimeout } from './with-timeout.js';

const neverResolves = () => new Promise<never>(() => {});

describe('withTimeout', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rejects with TimeoutError when the operation exceeds the deadline', async () => {
    // Arrange
    const result = withTimeout(neverResolves, { ms: 100, operation: 'db.ping' });
    const assertion = expect(result).rejects.toMatchObject({
      name: 'TimeoutError',
      operation: 'db.ping',
      timeoutMs: 100,
    });

    // Act
    await vi.advanceTimersByTimeAsync(100);

    // Assert
    await assertion;
  });

  it('passes an AbortSignal that aborts on timeout so the operation can cancel I/O', async () => {
    // Arrange
    let received: AbortSignal | undefined;
    const result = withTimeout(
      (signal) => {
        received = signal;
        return neverResolves();
      },
      { ms: 50, operation: 'erp.call' },
    );
    const assertion = expect(result).rejects.toBeInstanceOf(TimeoutError);
    expect(received?.aborted).toBe(false);

    // Act
    await vi.advanceTimersByTimeAsync(50);

    // Assert
    await assertion;
    expect(received?.aborted).toBe(true);
  });

  it('propagates the original error when the operation fails in time', async () => {
    // Arrange
    const operation = () => Promise.reject(new Error('falhou'));

    // Act
    const result = withTimeout(operation, { ms: 100, operation: 'db.ping' });

    // Assert
    await expect(result).rejects.toThrow('falhou');
  });

  it('leaves no pending timer after the operation finishes', async () => {
    // Arrange
    const operation = () => Promise.resolve(1);

    // Act
    await withTimeout(operation, { ms: 1_000, operation: 'db.ping' });

    // Assert
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves with the operation value when it finishes in time', async () => {
    // Arrange
    const operation = () => Promise.resolve('ok');

    // Act
    const result = withTimeout(operation, { ms: 100, operation: 'db.ping' });

    // Assert
    await expect(result).resolves.toBe('ok');
  });
});
