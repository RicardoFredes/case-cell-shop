import { randomUUID } from 'node:crypto';
import { createTestLogger } from '@test/helpers/logger.js';
import { afterAll, describe, expect, it } from 'vitest';
import { type Cache, createRedisCache, MemoryCache } from '@/infra/cache/index.js';

/** Real time: Redis expires keys on its own clock, so the TTL is short and the wait is real. */
const TTL_MS = 50;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Driver = { name: string; make: () => Cache; close: () => Promise<void> };

const makeRedisDriver = (url: string): Driver => {
  const { logger } = createTestLogger();
  const redis = createRedisCache({
    url,
    commandTimeoutMs: 1_000,
    connectTimeoutMs: 1_000,
    logger,
    keyPrefix: `test:${randomUUID()}:`,
  });
  return { name: 'RedisCache', make: () => redis.cache, close: redis.close };
};

// The same contract runs on every implementation; Redis only when one is available (TEST_REDIS_URL).
const DRIVERS: Driver[] = [
  { name: 'MemoryCache', make: () => new MemoryCache({ maxEntries: 100 }), close: async () => {} },
  ...(process.env.TEST_REDIS_URL ? [makeRedisDriver(process.env.TEST_REDIS_URL)] : []),
];

describe.each(DRIVERS)('Cache contract ($name)', ({ make, close }) => {
  afterAll(() => close());

  it('returns undefined for a missing key', async () => {
    // Arrange
    const sut = make();

    // Act
    const value = await sut.get(`missing:${randomUUID()}`);

    // Assert
    expect(value).toBeUndefined();
  });

  it('drops an entry after its TTL', async () => {
    // Arrange
    const sut = make();
    const key = `ttl:${randomUUID()}`;
    await sut.set(key, { n: 1 }, TTL_MS);

    // Act
    await wait(TTL_MS * 3);

    // Assert
    expect(await sut.get(key)).toBeUndefined();
  });

  it('returns a copy, so changing the value read does not change the cache', async () => {
    // Arrange
    const sut = make();
    const key = `copy:${randomUUID()}`;
    await sut.set(key, { items: [{ id: 'a' }] }, 10_000);
    const read = (await sut.get<{ items: Array<{ id: string }> }>(key)) as { items: Array<{ id: string }> };

    // Act
    read.items.push({ id: 'intrusa' });

    // Assert
    expect(await sut.get(key)).toEqual({ items: [{ id: 'a' }] });
  });

  it('stores a value and reads it back', async () => {
    // Arrange
    const sut = make();
    const key = `roundtrip:${randomUUID()}`;
    const page = { items: [{ id: 'a', priceCents: 4990 }], totalItems: 1 };

    // Act
    await sut.set(key, page, 10_000);

    // Assert
    expect(await sut.get(key)).toEqual(page);
  });
});
