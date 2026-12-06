import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { TimeoutError } from '../../src/shared/async/with-timeout.js';
import { createTestDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

describe('GET /ready', () => {
  it('returns 200 when the database answers ping', async () => {
    const database = await createTestDatabase();
    try {
      const app = createApp({ logger: createTestLogger().logger, database, erp: new FakeErpService() });

      const res = await app.request('/ready');

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ready', checks: { database: 'ok' } });
    } finally {
      await database.close();
    }
  });

  it('returns 503 as Problem Details when the database is unavailable', async () => {
    const database = await createTestDatabase();
    await database.close();
    const { logger, lines } = createTestLogger();
    const app = createApp({ logger, database, erp: new FakeErpService() });

    const res = await app.request('/ready');

    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(await res.json()).toMatchObject({ status: 503, code: 'NOT_READY' });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'readiness.failed', check: 'database' }));
  });

  it('returns 503 when ping times out', async () => {
    const database = {
      ping: () => Promise.reject(new TimeoutError('db.ping', 1_000)),
    };
    const app = createApp({ logger: createTestLogger().logger, database, erp: new FakeErpService() });

    const res = await app.request('/ready');

    expect(res.status).toBe(503);
  });

  it('GET /health still returns 200 with the database down (liveness only)', async () => {
    const database = { ping: () => Promise.reject(new Error('banco fora')) };
    const app = createApp({ logger: createTestLogger().logger, database, erp: new FakeErpService() });

    const res = await app.request('/health');

    expect(res.status).toBe(200);
  });

  it('appears in the OpenAPI spec with 200 and 503 responses', async () => {
    const app = createApp({
      logger: createTestLogger().logger,
      database: { ping: async () => {} },
      erp: new FakeErpService(),
    });

    const spec = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, { get: { responses: Record<string, unknown> } }>;
    };

    expect(Object.keys(spec.paths['/ready']?.get.responses ?? {})).toEqual(['200', '503']);
  });
});
