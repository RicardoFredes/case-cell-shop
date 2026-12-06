import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { getRequestContext } from '../../src/shared/http/context/request-context.js';
import { healthyDatabase } from '../helpers/database.js';
import { createTestLogger } from '../helpers/logger.js';

function appWithContextProbe() {
  const app = createApp({ logger: createTestLogger().logger, database: healthyDatabase });
  app.get('/probe', async (c) => {
    // Atravessa um await para garantir que o contexto sobrevive a código assíncrono.
    await new Promise((resolve) => setTimeout(resolve, 1));
    return c.json(getRequestContext() ?? null);
  });
  return app;
}

describe('request context', () => {
  it('gera requestId e usa como correlationId quando o cliente não envia nada', async () => {
    const res = await appWithContextProbe().request('/probe');
    const requestId = res.headers.get('x-request-id');

    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get('x-correlation-id')).toBe(requestId);
    expect(await res.json()).toEqual({ requestId, correlationId: requestId });
  });

  it('propaga x-request-id e x-correlation-id válidos vindos do cliente', async () => {
    const res = await appWithContextProbe().request('/probe', {
      headers: { 'x-request-id': 'req-1', 'x-correlation-id': 'jornada-42' },
    });

    expect(res.headers.get('x-request-id')).toBe('req-1');
    expect(res.headers.get('x-correlation-id')).toBe('jornada-42');
    expect(await res.json()).toEqual({ requestId: 'req-1', correlationId: 'jornada-42' });
  });

  it('descarta IDs inválidos para evitar injeção em logs', async () => {
    const res = await appWithContextProbe().request('/probe', {
      headers: { 'x-correlation-id': 'a b\tc'.repeat(50) },
    });

    expect(res.headers.get('x-correlation-id')).toBe(res.headers.get('x-request-id'));
  });

  it('isola o contexto entre requisições concorrentes', async () => {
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

  it('não há contexto fora de uma requisição', () => {
    expect(getRequestContext()).toBeUndefined();
  });
});
