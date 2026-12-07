import { createTestApp, type TestAppOverrides } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createRedisCache } from '@/infra/cache/index.js';
import { TimeoutError } from '@/shared/async/with-timeout.js';

const makeSut = (database?: TestAppOverrides['database']) => createTestApp(database ? { database } : {});

/** Migrated PGlite, closed automatically when the test ends. */
async function makeTestDatabase() {
  const database = await createTestDatabase();
  onTestFinished(() => database.close());
  return database;
}

describe('GET /ready', () => {
  it('returns 503 as Problem Details when the database is unavailable', async () => {
    // Arrange
    const database = await createTestDatabase();
    await database.close();
    const { client, lines } = makeSut(database);

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(res.body).toMatchObject({
      status: 503,
      code: 'NOT_READY',
      checks: { database: { status: 'down' } },
    });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'readiness.failed', check: 'database' }));
  });

  it('returns 503 when ping times out', async () => {
    // Arrange
    const { client } = makeSut({ ping: () => Promise.reject(new TimeoutError('db.ping', 1_000)) });

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(503);
  });

  it('returns 503 when the database is down, even with the cache answering', async () => {
    // Arrange
    const { client } = createTestApp({
      database: { ping: () => Promise.reject(new Error('banco fora')) },
      cacheHealth: { driver: 'redis', ping: () => Promise.resolve() },
    });

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'NOT_READY',
      checks: { database: { driver: 'pglite', status: 'down' }, cache: { driver: 'redis', status: 'ok' } },
    });
  });

  it('stays 200 with cache "degraded" and logs readiness.degraded when the cache is down', async () => {
    // Arrange
    const { client, lines } = createTestApp({
      cacheHealth: { driver: 'redis', ping: () => Promise.reject(new TimeoutError('cache.ping', 200)) },
    });

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ready',
      checks: {
        database: { driver: 'pglite', status: 'ok' },
        cache: { driver: 'redis', status: 'degraded' },
      },
    });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'readiness.degraded', check: 'cache' }));
  });

  it('reports a real Redis that cannot be reached as degraded', async () => {
    // Arrange
    const { logger } = createTestLogger();
    // Nothing listens on port 1: the connection is refused at once, as with Redis down.
    const redis = createRedisCache({
      url: 'redis://127.0.0.1:1',
      commandTimeoutMs: 1_000,
      connectTimeoutMs: 1_000,
      logger,
    });
    onTestFinished(() => redis.close());
    const { client } = createTestApp({ cacheHealth: { driver: 'redis', ping: () => redis.cache.ping() } });

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ checks: { cache: { driver: 'redis', status: 'degraded' } } });
  });

  it('GET /health still returns 200 with the database down (liveness only)', async () => {
    // Arrange
    const { client } = makeSut({ ping: () => Promise.reject(new Error('banco fora')) });

    // Act
    const res = await client.get('/health');

    // Assert
    expect(res.status).toBe(200);
  });

  it('appears in the OpenAPI spec with 200 and 503 responses', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    const { body: spec } = await client.get<{
      paths: Record<string, { get: { responses: Record<string, unknown> } }>;
    }>('/openapi.json');

    // Assert
    expect(Object.keys(spec.paths['/ready']?.get.responses ?? {})).toEqual(['200', '503']);
  });

  it('stays 200 with queue "degraded" when the broker is unreachable', async () => {
    // Arrange
    const { client, lines } = createTestApp({ queueHealth: { driver: 'rabbitmq', connected: () => false } });

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ checks: { queue: { driver: 'rabbitmq', status: 'degraded' } } });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'readiness.degraded', check: 'queue' }));
  });

  it('returns 200 when the database answers ping', async () => {
    // Arrange
    const { client } = makeSut(await makeTestDatabase());

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ready',
      checks: { database: { driver: 'pglite', status: 'ok' }, cache: { driver: 'memory', status: 'ok' } },
    });
  });

  it('reports cache "ok" when the cache answers ping', async () => {
    // Arrange
    const { client } = createTestApp({ cacheHealth: { driver: 'redis', ping: () => Promise.resolve() } });

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ready',
      checks: { database: { driver: 'pglite', status: 'ok' }, cache: { driver: 'redis', status: 'ok' } },
    });
  });
});
