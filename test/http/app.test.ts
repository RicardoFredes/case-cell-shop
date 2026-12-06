import { describe, expect, it } from 'vitest';
import { createTestApp } from '../helpers/app.js';

describe('app', () => {
  const { app } = createTestApp();

  it('GET /health returns 200 with x-request-id and x-correlation-id', async () => {
    const res = await app.request('/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok' });
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(res.headers.get('x-correlation-id')).toBeTruthy();
  });

  it('GET /openapi.json exposes the spec with /health and the ProblemDetails schema', async () => {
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

  it('GET /docs serves the Scalar UI', async () => {
    const res = await app.request('/docs');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
  });
});
