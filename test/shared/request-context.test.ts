import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { getRequestContext } from '../../src/shared/http/context/request-context.js';
import { healthyDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

function appWithContextProbe() {
  const app = createApp({
    logger: createTestLogger().logger,
    database: healthyDatabase,
    erp: new FakeErpService(),
  });
  app.get('/probe', async (c) => {
    // Atravessa um await para garantir que o contexto sobrevive a código assíncrono.
    await new Promise((resolve) => setTimeout(resolve, 1));
    return c.json(getRequestContext() ?? null);
  });
  return app;
}

describe('request context', () => {
  it('generates a requestId and reuses it as correlationId when the client sends none', async () => {
    const res = await appWithContextProbe().request('/probe');
    const requestId = res.headers.get('x-request-id');

    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get('x-correlation-id')).toBe(requestId);
    expect(await res.json()).toEqual({ requestId, correlationId: requestId });
  });

  it('propagates valid x-request-id and x-correlation-id from the client', async () => {
    const res = await appWithContextProbe().request('/probe', {
      headers: { 'x-request-id': 'req-1', 'x-correlation-id': 'jornada-42' },
    });

    expect(res.headers.get('x-request-id')).toBe('req-1');
    expect(res.headers.get('x-correlation-id')).toBe('jornada-42');
    expect(await res.json()).toEqual({ requestId: 'req-1', correlationId: 'jornada-42' });
  });

  it('discards invalid ids to prevent log injection', async () => {
    const res = await appWithContextProbe().request('/probe', {
      headers: { 'x-correlation-id': 'a b\tc'.repeat(50) },
    });

    expect(res.headers.get('x-correlation-id')).toBe(res.headers.get('x-request-id'));
  });

  it('isolates the context across concurrent requests', async () => {
    const app = appWithContextProbe();
    const ids = Array.from({ length: 50 }, (_, i) => `corr-${i}`);

    const bodies = await Promise.all(
      ids.map(async (id) => {
        const res = await app.request('/probe', { headers: { 'x-correlation-id': id } });
        return (await res.json()) as { correlationId: string };
      }),
    );

    expect(bodies.map((b) => b.correlationId)).toEqual(ids);
  });

  it('has no context outside a request', () => {
    expect(getRequestContext()).toBeUndefined();
  });
});
