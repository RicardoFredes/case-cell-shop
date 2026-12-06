import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { healthyDatabase } from './helpers/database.js';
import { createTestLogger } from './helpers/logger.js';

describe('app', () => {
  const app = createApp({ logger: createTestLogger().logger, database: healthyDatabase });

  it('GET /health responde 200 com x-request-id e x-correlation-id', async () => {
    const res = await app.request('/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok' });
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(res.headers.get('x-correlation-id')).toBeTruthy();
  });

  it('GET /openapi.json expõe a especificação com /health e o schema ProblemDetails', async () => {
    const res = await app.request('/openapi.json');

    expect(res.status).toBe(200);
    const spec = (await res.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    };
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths).toHaveProperty('/health');
    expect(spec.components.schemas).toHaveProperty('ProblemDetails');
  });

  it('GET /docs serve a UI do Scalar', async () => {
    const res = await app.request('/docs');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
  });
});
