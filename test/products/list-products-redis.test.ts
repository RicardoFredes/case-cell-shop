import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { seedProduct } from '@test/helpers/erp.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRedisCache } from '@/infra/cache/index.js';
import type { Database } from '@/infra/database/client.js';
import { FakeErpService } from '@/infra/erp/index.js';
import { seedStock } from '@/modules/inventory/index.js';

/** Nothing listens on port 1: the connection is refused at once, as with Redis down. */
const UNREACHABLE_REDIS_URL = 'redis://127.0.0.1:1';

describe('GET /products with Redis', () => {
  let database: Database;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    database = await createTestDatabase();
    await seedStock(database, [{ productId: seedProduct(0).id, available: 5 }]);
  });
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
    await database.close();
  });

  /** Redis cache with its own client and logger; `keyPrefix` shared by the "instances" of one test. */
  const makeRedisCache = async (url: string, keyPrefix: string, { waitReady = true } = {}) => {
    const { logger, lines } = createTestLogger();
    const redis = createRedisCache({
      url,
      commandTimeoutMs: 1_000,
      connectTimeoutMs: 1_000,
      logger,
      keyPrefix,
    });
    closers.push(redis.close);
    if (waitReady) {
      await vi.waitFor(() =>
        expect(lines).toContainEqual(expect.objectContaining({ event: 'cache.redis_connected' })),
      );
    }
    return redis.cache;
  };

  describe('dependency failures', () => {
    it('answers 200 straight from the ERP and logs products.cache_unavailable when Redis is down', async () => {
      // Arrange
      const catalogCache = await makeRedisCache(UNREACHABLE_REDIS_URL, 'down:', { waitReady: false });
      const { client, lines } = createTestApp({ database, catalogCache });

      // Act
      const res = await client.get('/products');

      // Assert
      expect(res.status).toBe(200);
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'products.cache_unavailable', operation: 'get' }),
      );
    });
  });

  describe.runIf(process.env.TEST_REDIS_URL)('happy path (Redis available)', () => {
    const url = process.env.TEST_REDIS_URL ?? '';

    it('calls the ERP once for repeated requests', async () => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const catalogCache = await makeRedisCache(url, `test:${randomUUID()}:`);
      const { client } = createTestApp({ database, erp, catalogCache });

      // Act
      await client.get('/products');
      const res = await client.get('/products');

      // Assert
      expect(res.status).toBe(200);
      expect(listProducts).toHaveBeenCalledTimes(1);
    });

    it('shares the catalog between two instances: the second one does not call the ERP', async () => {
      // Arrange
      const erp = new FakeErpService();
      const listProducts = vi.spyOn(erp, 'listProducts');
      const keyPrefix = `test:${randomUUID()}:`;
      const first = createTestApp({ database, erp, catalogCache: await makeRedisCache(url, keyPrefix) });
      const second = createTestApp({ database, erp, catalogCache: await makeRedisCache(url, keyPrefix) });

      // Act
      await first.client.get('/products');
      const res = await second.client.get('/products');

      // Assert
      expect(res.status).toBe(200);
      expect(listProducts).toHaveBeenCalledTimes(1);
    });
  });
});
