import { createTestLogger } from '@test/helpers/logger.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInfra, type Infra } from '@/composition/infra.js';
import { loadConfig } from '@/config.js';
import { MemoryCache } from '@/infra/cache/index.js';
import { ErpFaultSettings, ErpHeldCalls, FakeErpService, UnstableErpService } from '@/infra/erp/index.js';

const opened: Infra[] = [];

/** Without DATABASE_URL and REDIS_URL: in-memory PGlite and in-memory cache. */
const makeSut = async (env: Record<string, string> = {}) => {
  const { logger, lines } = createTestLogger();
  const sut = await createInfra(loadConfig(env), logger);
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

  it('injects the ERP directly, without fault control, in production', async () => {
    // Arrange
    const { sut } = await makeSut({ NODE_ENV: 'production' });

    // Act
    const { erp, erpFaults, erpHeldCalls } = sut;

    // Assert
    expect(erp).toBeInstanceOf(FakeErpService);
    expect(erpFaults).toBeUndefined();
    expect(erpHeldCalls).toBeUndefined();
  });

  it('wraps the ERP in the healthy UnstableErpService outside production, so faults can be turned on at runtime', async () => {
    // Arrange
    const { sut } = await makeSut();

    // Act
    const { erp, erpFaults, erpHeldCalls } = sut;

    // Assert
    expect(erp).toBeInstanceOf(UnstableErpService);
    expect(erpFaults).toBeInstanceOf(ErpFaultSettings);
    expect(erpHeldCalls).toBeInstanceOf(ErpHeldCalls);
    expect(erpFaults?.current()).toMatchObject({
      failureRate: 0,
      hangRate: 0,
      lostResponseRate: 0,
      holdRate: 0,
      latencyMs: 0,
    });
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
