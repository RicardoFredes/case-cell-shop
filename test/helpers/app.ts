import { type AppDeps, createApp } from '../../src/app.js';
import type { AppDatabase } from '../../src/infra/database/client.js';
import { FakeErpService } from '../../src/infra/erp/index.js';
import { createTestClient } from './client.js';
import { healthyDatabase } from './database.js';
import { createTestLogger } from './logger.js';

type DefaultDeps = Omit<AppDeps, 'erp'> & { erp: FakeErpService };

/** Prazo curto do ERP nos testes: nenhum teste fica esperando o padrão de produção. */
const TEST_ERP_TIMEOUT_MS = 1_000;

/**
 * Banco padrão dos testes que não tocam dados: responde ao ping e falha com mensagem clara se algum
 * repositório tentar usá-lo. Teste que lê ou grava passa `database: await createTestDatabase()`.
 */
const databaseWithoutData: AppDeps['database'] = {
  ...healthyDatabase,
  db: new Proxy({} as AppDatabase, {
    get() {
      throw new Error('banco sem dados neste teste: passe `database` (createTestDatabase) no createTestApp');
    },
  }),
};

/** Testes de infraestrutura (ex.: readiness) passam só `ping`; o helper completa o `db`. */
type TestDatabase = AppDeps['database'] | { ping(): Promise<void> };

/** O que um teste pode sobrescrever: qualquer dependência, com o banco podendo vir sem `db`. */
export type TestAppOverrides = Partial<Omit<AppDeps, 'database'>> & { database?: TestDatabase };

/** Padrões trocados pelo que o teste passou, preservando o tipo concreto (ex.: `deps.erp.updateProduct`). */
export type TestAppDeps<TOverrides extends TestAppOverrides> = Omit<DefaultDeps, keyof TOverrides> &
  Omit<TOverrides, 'database'> & { database: AppDeps['database'] };

/**
 * Monta o app com as dependências padrão dos testes de integração; cada teste sobrescreve só o que
 * importa para ele. Dependência nova do `createApp` muda só este helper. `client` faz as requisições
 * (`client.get`, `client.post`); `app` fica para quem registra rota de teste. `lines` traz os logs do
 * logger de teste (vazio se o teste passar o próprio `logger`).
 */
export function createTestApp<TOverrides extends TestAppOverrides = Record<never, never>>(
  overrides?: TOverrides,
) {
  const { logger, lines } = createTestLogger();
  const defaults: DefaultDeps = {
    logger,
    database: databaseWithoutData,
    erp: new FakeErpService(),
    erpCatalogTimeoutMs: TEST_ERP_TIMEOUT_MS,
    erpPricingTimeoutMs: TEST_ERP_TIMEOUT_MS,
  };
  const database: AppDeps['database'] = { ...databaseWithoutData, ...overrides?.database };
  const merged = { ...defaults, ...overrides, database };
  const app = createApp(merged);
  return { app, client: createTestClient(app), lines, deps: merged as unknown as TestAppDeps<TOverrides> };
}
