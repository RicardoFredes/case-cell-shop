import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('config', () => {
  it('aplica os defaults quando nada é informado', () => {
    expect(loadConfig({})).toMatchObject({
      PORT: 3000,
      LOG_LEVEL: 'info',
      OTEL_SERVICE_NAME: 'case-cell-shop',
    });
  });

  it('trata variável vazia como ausente (ex.: compose com VAR vazia)', () => {
    expect(loadConfig({ PORT: '', LOG_LEVEL: '' })).toMatchObject({ PORT: 3000, LOG_LEVEL: 'info' });
  });

  it('converte e valida os valores informados', () => {
    expect(loadConfig({ PORT: '8080', LOG_LEVEL: 'debug' })).toMatchObject({
      PORT: 8080,
      LOG_LEVEL: 'debug',
    });
    expect(() => loadConfig({ PORT: 'abc' })).toThrow();
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow();
  });
});

describe('config do banco', () => {
  it('DATABASE_URL é opcional (sem ela, o app usa PGlite)', () => {
    expect(loadConfig({}).DATABASE_URL).toBeUndefined();
    expect(loadConfig({ DATABASE_URL: '' }).DATABASE_URL).toBeUndefined();
  });

  it('aplica defaults de pool e timeouts do banco', () => {
    expect(loadConfig({})).toMatchObject({
      DB_POOL_MAX: 10,
      DB_CONNECTION_TIMEOUT_MS: 2_000,
      DB_STATEMENT_TIMEOUT_MS: 5_000,
      DB_PING_TIMEOUT_MS: 1_000,
    });
  });

  it('rejeita DATABASE_URL que não seja postgres', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://localhost/db' })).toThrow();
  });
});
