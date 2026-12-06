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
