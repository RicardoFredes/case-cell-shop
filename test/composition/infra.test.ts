import { createTestLogger } from '@test/helpers/logger.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInfra, type Infra } from '@/composition/infra.js';
import { loadConfig } from '@/config.js';
import { MemoryCache } from '@/infra/cache/index.js';
import {
  ErpFaultSettings,
  ErpHeldCalls,
  ErpUnavailableError,
  HEALTHY_ERP_FAULTS,
  ObservedErpService,
} from '@/infra/erp/index.js';
import { MemoryQueue, RabbitQueue } from '@/infra/queue/index.js';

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

  it('injects the measured ERP, without fault control, in production', async () => {
    // Arrange
    const { sut } = await makeSut({ NODE_ENV: 'production' });

    // Act
    const { erp, erpFaults, erpHeldCalls } = sut;

    // Assert
    expect(erp).toBeInstanceOf(ObservedErpService);
    expect(erpFaults).toBeUndefined();
    expect(erpHeldCalls).toBeUndefined();
  });

  it('measures the ERP outside the simulated faults, which start healthy and can be turned on at runtime', async () => {
    // Arrange
    const { sut } = await makeSut();
    const { erp, erpFaults, erpHeldCalls } = sut;
    const initialFaults = erpFaults?.current();

    // Act
    erpFaults?.update({ ...HEALTHY_ERP_FAULTS, failureRate: 1 });
    const call = erp.listProducts({ page: 1, limit: 10 });

    // Assert
    await expect(call).rejects.toBeInstanceOf(ErpUnavailableError);
    expect(erp).toBeInstanceOf(ObservedErpService);
    expect(erpFaults).toBeInstanceOf(ErpFaultSettings);
    expect(erpHeldCalls).toBeInstanceOf(ErpHeldCalls);
    expect(initialFaults).toMatchObject({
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
    expect(sut.queue).toBeInstanceOf(MemoryQueue);
    expect(sut.queueHealth).toBeUndefined();
    expect(lines).toContainEqual(expect.objectContaining({ event: 'queue.selected', driver: 'memory' }));
  });

  it.runIf(process.env.TEST_RABBITMQ_URL)('uses RabbitMQ when RABBITMQ_URL is configured', async () => {
    // Arrange
    const { sut, lines } = await makeSut({ RABBITMQ_URL: process.env.TEST_RABBITMQ_URL ?? '' });

    // Act
    const closed = await sut.close();

    // Assert
    expect(sut.queue).toBeInstanceOf(RabbitQueue);
    expect(sut.queueHealth?.driver).toBe('rabbitmq');
    expect(lines).toContainEqual(expect.objectContaining({ event: 'queue.selected', driver: 'rabbitmq' }));
    expect(closed).toBe(true);
  });
});
