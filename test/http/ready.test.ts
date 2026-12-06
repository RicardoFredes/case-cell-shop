import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { TimeoutError } from '../../src/shared/async/with-timeout.js';
import { createTestDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

describe('GET /ready', () => {
  it('responde 200 quando o banco responde ao ping', async () => {
    const database = await createTestDatabase();
    try {
      const app = createApp({ logger: createTestLogger().logger, database });

      const res = await app.request('/ready');

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ready', checks: { database: 'ok' } });
    } finally {
      await database.close();
    }
  });

  it('responde 503 em Problem Details quando o banco está indisponível', async () => {
    const database = await createTestDatabase();
    await database.close();
    const { logger, lines } = createTestLogger();
    const app = createApp({ logger, database });

    const res = await app.request('/ready');

    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(await res.json()).toMatchObject({ status: 503, code: 'NOT_READY' });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'readiness.failed', check: 'database' }));
  });

  it('responde 503 quando o ping estoura o timeout', async () => {
    const database = {
      ping: () => Promise.reject(new TimeoutError('db.ping', 1_000)),
    };
    const app = createApp({ logger: createTestLogger().logger, database });

    const res = await app.request('/ready');

    expect(res.status).toBe(503);
  });

  it('GET /health continua respondendo 200 mesmo com o banco fora (é só liveness)', async () => {
    const database = { ping: () => Promise.reject(new Error('banco fora')) };
    const app = createApp({ logger: createTestLogger().logger, database });

    const res = await app.request('/health');

    expect(res.status).toBe(200);
  });

  it('aparece na especificação OpenAPI com as respostas 200 e 503', async () => {
    const app = createApp({ logger: createTestLogger().logger, database: { ping: async () => {} } });

    const spec = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, { get: { responses: Record<string, unknown> } }>;
    };

    expect(Object.keys(spec.paths['/ready']?.get.responses ?? {})).toEqual(['200', '503']);
  });
});
