import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeoutError } from '@/shared/async/with-timeout.js';
import { RedisCache, type RedisCommands } from './redis-cache.js';

const COMMAND_TIMEOUT_MS = 50;

type SutTypes = {
  sut: RedisCache;
  get: ReturnType<typeof vi.fn<RedisCommands['get']>>;
  set: ReturnType<typeof vi.fn<RedisCommands['set']>>;
  ping: ReturnType<typeof vi.fn<RedisCommands['ping']>>;
};

const makeSut = (): SutTypes => {
  const get = vi.fn<RedisCommands['get']>().mockResolvedValue(null);
  const set = vi.fn<RedisCommands['set']>().mockResolvedValue('OK');
  const ping = vi.fn<RedisCommands['ping']>().mockResolvedValue('PONG');
  const sut = new RedisCache({
    client: { get, set, ping },
    commandTimeoutMs: COMMAND_TIMEOUT_MS,
    keyPrefix: 'ccs:',
  });
  return { sut, get, set, ping };
};

const neverResolves = () => new Promise<never>(() => {});

describe('RedisCache', () => {
  afterEach(() => vi.useRealTimers());

  describe('dependency failures', () => {
    it('rejects with TimeoutError when a command exceeds commandTimeoutMs', async () => {
      // Arrange
      vi.useFakeTimers();
      const { sut, get } = makeSut();
      get.mockImplementation(neverResolves);
      const assertion = expect(sut.get('key')).rejects.toBeInstanceOf(TimeoutError);

      // Act
      await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);

      // Assert
      await assertion;
    });

    it('rejects ping with TimeoutError when Redis does not answer in time', async () => {
      // Arrange
      vi.useFakeTimers();
      const { sut, ping } = makeSut();
      ping.mockImplementation(neverResolves);
      const assertion = expect(sut.ping()).rejects.toBeInstanceOf(TimeoutError);

      // Act
      await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);

      // Assert
      await assertion;
    });

    it('passes a client error to the caller, who decides how to degrade', async () => {
      // Arrange
      const { sut, set } = makeSut();
      set.mockRejectedValue(new Error('The client is closed'));

      // Act
      const promise = sut.set('key', { n: 1 }, 1_000);

      // Assert
      await expect(promise).rejects.toThrow('The client is closed');
    });
  });

  describe('happy path', () => {
    it('returns undefined for a missing key', async () => {
      // Arrange
      const { sut, get } = makeSut();

      // Act
      const value = await sut.get('missing');

      // Assert
      expect(value).toBeUndefined();
      expect(get).toHaveBeenCalledWith('ccs:missing');
    });

    it('stores JSON with the PX expiration under the prefixed key', async () => {
      // Arrange
      const { sut, set } = makeSut();

      // Act
      await sut.set('products:catalog:page=1:limit=20', { items: [{ id: 'a' }] }, 10_000);

      // Assert
      expect(set).toHaveBeenCalledWith('ccs:products:catalog:page=1:limit=20', '{"items":[{"id":"a"}]}', {
        expiration: { type: 'PX', value: 10_000 },
      });
    });

    it('parses the stored JSON on read', async () => {
      // Arrange
      const { sut, get } = makeSut();
      get.mockResolvedValue('{"items":[{"id":"a"}],"totalItems":1}');

      // Act
      const value = await sut.get('key');

      // Assert
      expect(value).toEqual({ items: [{ id: 'a' }], totalItems: 1 });
    });
  });
});
