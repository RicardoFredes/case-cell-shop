import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimeoutError, withTimeout } from '../../src/shared/async/with-timeout.js';

describe('withTimeout', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolve com o valor da operação quando ela termina antes do prazo', async () => {
    const result = withTimeout(() => Promise.resolve('ok'), { ms: 100, operation: 'db.ping' });

    await expect(result).resolves.toBe('ok');
  });

  it('rejeita com TimeoutError quando a operação passa do prazo', async () => {
    const result = withTimeout(() => new Promise<never>(() => {}), { ms: 100, operation: 'db.ping' });
    const assertion = expect(result).rejects.toMatchObject({
      name: 'TimeoutError',
      operation: 'db.ping',
      timeoutMs: 100,
    });

    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });

  it('repassa um AbortSignal que é abortado no timeout, para a operação poder cancelar o I/O', async () => {
    let received: AbortSignal | undefined;
    const result = withTimeout(
      (signal) => {
        received = signal;
        return new Promise<never>(() => {});
      },
      { ms: 50, operation: 'erp.call' },
    );
    const assertion = expect(result).rejects.toBeInstanceOf(TimeoutError);

    expect(received?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    expect(received?.aborted).toBe(true);
  });

  it('propaga o erro original quando a operação falha antes do prazo', async () => {
    const result = withTimeout(() => Promise.reject(new Error('falhou')), { ms: 100, operation: 'db.ping' });

    await expect(result).rejects.toThrow('falhou');
  });

  it('não deixa timer pendurado depois que a operação termina', async () => {
    await withTimeout(() => Promise.resolve(1), { ms: 1_000, operation: 'db.ping' });

    expect(vi.getTimerCount()).toBe(0);
  });
});
