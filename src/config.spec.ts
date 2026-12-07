import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('config', () => {
  it('rejects a non-numeric PORT', () => {
    // Arrange
    const env = { PORT: 'abc' };

    // Act
    const load = () => loadConfig(env);

    // Assert
    expect(load).toThrow();
  });

  it('rejects an unknown LOG_LEVEL', () => {
    // Arrange
    const env = { LOG_LEVEL: 'verbose' };

    // Act
    const load = () => loadConfig(env);

    // Assert
    expect(load).toThrow();
  });

  it('treats an empty variable as unset (e.g. compose with an empty VAR)', () => {
    // Arrange
    const env = { PORT: '', LOG_LEVEL: '' };

    // Act
    const config = loadConfig(env);

    // Assert
    expect(config).toMatchObject({ PORT: 3000, LOG_LEVEL: 'info' });
  });

  it('applies defaults when nothing is set', () => {
    // Arrange
    const env = {};

    // Act
    const config = loadConfig(env);

    // Assert
    expect(config).toMatchObject({ PORT: 3000, LOG_LEVEL: 'info', OTEL_SERVICE_NAME: 'case-cell-shop' });
  });

  it('coerces and validates the given values', () => {
    // Arrange
    const env = { PORT: '8080', LOG_LEVEL: 'debug' };

    // Act
    const config = loadConfig(env);

    // Assert
    expect(config).toMatchObject({ PORT: 8080, LOG_LEVEL: 'debug' });
  });
});

describe('database config', () => {
  it('rejects a non-postgres DATABASE_URL', () => {
    // Arrange
    const env = { DATABASE_URL: 'mysql://localhost/db' };

    // Act
    const load = () => loadConfig(env);

    // Assert
    expect(load).toThrow();
  });

  it.each([
    { case: 'absent', env: {} },
    { case: 'empty', env: { DATABASE_URL: '' } },
  ])('DATABASE_URL is optional (without it the app uses PGlite): $case', ({ env }) => {
    // Act
    const config = loadConfig(env);

    // Assert
    expect(config.DATABASE_URL).toBeUndefined();
  });

  it('applies database pool and timeout defaults', () => {
    // Arrange
    const env = {};

    // Act
    const config = loadConfig(env);

    // Assert
    expect(config).toMatchObject({
      DB_POOL_MAX: 10,
      DB_CONNECTION_TIMEOUT_MS: 2_000,
      DB_STATEMENT_TIMEOUT_MS: 5_000,
      DB_PING_TIMEOUT_MS: 1_000,
    });
  });

  it('applies ERP timeout defaults for the catalog, the invoice and the product sync', () => {
    // Arrange
    const env = {};

    // Act
    const config = loadConfig(env);

    // Assert
    expect(config).toMatchObject({
      ERP_CATALOG_TIMEOUT_MS: 1_500,
      ERP_INVOICE_TIMEOUT_MS: 3_000,
      ERP_SYNC_TIMEOUT_MS: 3_000,
      ERP_OUTAGE_TOLERANCE_MS: 900_000,
      PRODUCT_SYNC_INTERVAL_MS: 60_000,
    });
  });
});

describe('CORS config', () => {
  it.each([
    [{}, ['*']],
    [{ CORS_ORIGINS: 'https://loja.example' }, ['https://loja.example']],
    [
      { CORS_ORIGINS: ' https://loja.example , https://admin.example ' },
      ['https://loja.example', 'https://admin.example'],
    ],
  ])('reads %o as the origin list %o', (env, expected) => {
    // Act
    const config = loadConfig(env);

    // Assert
    expect(config.CORS_ORIGINS).toEqual(expected);
  });
});
