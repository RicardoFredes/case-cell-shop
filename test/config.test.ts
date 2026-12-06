import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('config', () => {
  it('applies defaults when nothing is set', () => {
    expect(loadConfig({})).toMatchObject({
      PORT: 3000,
      LOG_LEVEL: 'info',
      OTEL_SERVICE_NAME: 'case-cell-shop',
    });
  });

  it('treats an empty variable as unset (e.g. compose with an empty VAR)', () => {
    expect(loadConfig({ PORT: '', LOG_LEVEL: '' })).toMatchObject({ PORT: 3000, LOG_LEVEL: 'info' });
  });

  it('coerces and validates the given values', () => {
    expect(loadConfig({ PORT: '8080', LOG_LEVEL: 'debug' })).toMatchObject({
      PORT: 8080,
      LOG_LEVEL: 'debug',
    });
    expect(() => loadConfig({ PORT: 'abc' })).toThrow();
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow();
  });
});

describe('database config', () => {
  it('DATABASE_URL is optional (without it the app uses PGlite)', () => {
    expect(loadConfig({}).DATABASE_URL).toBeUndefined();
    expect(loadConfig({ DATABASE_URL: '' }).DATABASE_URL).toBeUndefined();
  });

  it('applies database pool and timeout defaults', () => {
    expect(loadConfig({})).toMatchObject({
      DB_POOL_MAX: 10,
      DB_CONNECTION_TIMEOUT_MS: 2_000,
      DB_STATEMENT_TIMEOUT_MS: 5_000,
      DB_PING_TIMEOUT_MS: 1_000,
    });
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://localhost/db' })).toThrow();
  });
});
