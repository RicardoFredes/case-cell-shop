import { describe, expect, it, onTestFinished } from 'vitest';
import { TimeoutError } from '../../src/shared/async/with-timeout.js';
import { createTestApp, type TestAppOverrides } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/database.js';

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
    expect(res.body).toMatchObject({ status: 503, code: 'NOT_READY' });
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

  it('returns 200 when the database answers ping', async () => {
    // Arrange
    const { client } = makeSut(await makeTestDatabase());

    // Act
    const res = await client.get('/ready');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { database: 'ok' } });
  });
});
