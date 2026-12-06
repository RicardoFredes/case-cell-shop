import { describe, expect, it, onTestFinished } from 'vitest';
import type { AppDeps } from '../../src/app.js';
import { TimeoutError } from '../../src/shared/async/with-timeout.js';
import { createTestApp } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/database.js';

const makeSut = (database?: AppDeps['database']) => createTestApp(database ? { database } : {});

/** PGlite migrado, fechado automaticamente ao fim do teste. */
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
    const { app, lines } = makeSut(database);

    // Act
    const res = await app.request('/ready');

    // Assert
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(await res.json()).toMatchObject({ status: 503, code: 'NOT_READY' });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'readiness.failed', check: 'database' }));
  });

  it('returns 503 when ping times out', async () => {
    // Arrange
    const { app } = makeSut({ ping: () => Promise.reject(new TimeoutError('db.ping', 1_000)) });

    // Act
    const res = await app.request('/ready');

    // Assert
    expect(res.status).toBe(503);
  });

  it('GET /health still returns 200 with the database down (liveness only)', async () => {
    // Arrange
    const { app } = makeSut({ ping: () => Promise.reject(new Error('banco fora')) });

    // Act
    const res = await app.request('/health');

    // Assert
    expect(res.status).toBe(200);
  });

  it('appears in the OpenAPI spec with 200 and 503 responses', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const spec = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, { get: { responses: Record<string, unknown> } }>;
    };

    // Assert
    expect(Object.keys(spec.paths['/ready']?.get.responses ?? {})).toEqual(['200', '503']);
  });

  it('returns 200 when the database answers ping', async () => {
    // Arrange
    const { app } = makeSut(await makeTestDatabase());

    // Act
    const res = await app.request('/ready');

    // Assert
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ready', checks: { database: 'ok' } });
  });
});
