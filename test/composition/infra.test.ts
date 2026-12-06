import { createTestLogger } from '@test/helpers/logger.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInfra, type Infra } from '@/composition/infra.js';
import { loadConfig } from '@/config.js';
import { MemoryCache } from '@/infra/cache/index.js';

const opened: Infra[] = [];

/** Without DATABASE_URL and REDIS_URL: in-memory PGlite and in-memory cache. */
const makeSut = async () => {
  const { logger, lines } = createTestLogger();
  const sut = await createInfra(loadConfig({}), logger);
  opened.push(sut);
  return { sut, lines };
};

describe('createInfra', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(opened.splice(0).map((infra) => infra.database.close().catch(() => {})));
  });

  it('resolves false and logs when a resource fails to close', async () => {
    // Arrange
    const { sut, lines } = await makeSut();
    vi.spyOn(sut.database, 'close').mockRejectedValueOnce(new Error('close failed'));

    // Act
    const closed = await sut.close();

    // Assert
    expect(closed).toBe(false);
    expect(lines).toContainEqual(expect.objectContaining({ level: 'error', event: 'db.close_failed' }));
  });

  it('closes every resource and resolves true', async () => {
    // Arrange
    const { sut } = await makeSut();

    // Act
    const closed = await sut.close();

    // Assert
    expect(closed).toBe(true);
    await expect(sut.database.ping()).rejects.toThrow();
  });

  it('boots a migrated and seeded PGlite with the in-memory cache when no URL is configured', async () => {
    // Arrange
    const { sut, lines } = await makeSut();

    // Act
    const ping = sut.database.ping();

    // Assert
    await expect(ping).resolves.toBeUndefined();
    expect(sut.database.driver).toBe('pglite');
    expect(sut.catalogCache).toBeInstanceOf(MemoryCache);
    expect(lines).toContainEqual(expect.objectContaining({ event: 'db.seeded' }));
    expect(lines).toContainEqual(expect.objectContaining({ event: 'cache.selected', driver: 'memory' }));
  });
});
