import { createTestApp } from '@test/helpers/app.js';
import { describe, expect, it } from 'vitest';

const makeSut = () => createTestApp();

describe('app', () => {
  it('GET /docs serves the Scalar UI', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    const res = await client.get('/docs');

    // Assert
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
  });

  it('GET /openapi.json exposes the spec with /health and the ProblemDetails schema', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    const res = await client.get<{
      openapi: string;
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    }>('/openapi.json');

    // Assert
    expect(res.status).toBe(200);
    const spec = res.body;
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths).toHaveProperty('/health');
    expect(spec.components.schemas).toHaveProperty('ProblemDetails');
  });

  it('GET /health returns 200 with x-request-id and x-correlation-id', async () => {
    // Arrange
    const { client } = makeSut();

    // Act
    const res = await client.get('/health');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(res.headers.get('x-correlation-id')).toBeTruthy();
  });
});
