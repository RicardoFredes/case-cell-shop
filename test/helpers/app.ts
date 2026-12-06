import { type AppDeps, createApp } from '../../src/app.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { healthyDatabase } from './database.js';
import { createTestLogger } from './logger.js';

type DefaultDeps = Omit<AppDeps, 'erp'> & { erp: FakeErpService };

/** Padrões trocados pelo que o teste passou, preservando o tipo concreto (ex.: `deps.erp.updateProduct`). */
export type TestAppDeps<TOverrides extends Partial<AppDeps>> = Omit<DefaultDeps, keyof TOverrides> &
  TOverrides;

/**
 * Monta o app com as dependências padrão dos testes de integração; cada teste sobrescreve só o que
 * importa para ele. Dependência nova do `createApp` muda só este helper. `lines` traz os logs do logger
 * de teste (vazio se o teste passar o próprio `logger`).
 */
export function createTestApp<TOverrides extends Partial<AppDeps> = Record<never, never>>(
  overrides?: TOverrides,
) {
  const { logger, lines } = createTestLogger();
  const defaults: DefaultDeps = { logger, database: healthyDatabase, erp: new FakeErpService() };
  const merged = { ...defaults, ...overrides };
  return { app: createApp(merged), lines, deps: merged as TestAppDeps<TOverrides> };
}
