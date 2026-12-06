import { type AppDeps, createApp } from '../../src/app.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { healthyDatabase } from './database.js';
import { createTestLogger } from './logger.js';

/**
 * Monta o app com as dependências padrão dos testes de integração; cada teste sobrescreve só o que
 * importa para ele. Dependência nova do `createApp` muda só este helper. `lines` traz os logs do logger
 * de teste (vazio se o teste passar o próprio `logger`).
 */
export function createTestApp(overrides: Partial<AppDeps> = {}) {
  const { logger, lines } = createTestLogger();
  const deps: AppDeps = { logger, database: healthyDatabase, erp: new FakeErpService(), ...overrides };
  return { app: createApp(deps), lines, deps };
}
