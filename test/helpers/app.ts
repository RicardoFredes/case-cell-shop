import { createApp } from '@/app.js';
import { createUseCases, type UseCasesDeps } from '@/composition/use-cases.js';
import { MemoryCache } from '@/infra/cache/index.js';
import type { AppDatabase } from '@/infra/database/client.js';
import { type ErpFaultSettings, type ErpHeldCalls, FakeErpService } from '@/infra/erp/index.js';
import { FakePaymentGateway } from '@/infra/payment/index.js';
import type { Telemetry } from '@/infra/telemetry/telemetry.js';
import type { HealthDeps } from '@/shared/http/health.routes.js';
import { createTestClient } from './client.js';
import { healthyDatabase } from './database.js';
import { createTestLogger } from './logger.js';
import { createTestTelemetry } from './telemetry.js';

/** What `createApp` and `createUseCases` need, with the database carrying both `ping` and `db`. */
type AppDeps = Omit<UseCasesDeps, 'db'> & {
  database: HealthDeps['database'] & { db: AppDatabase };
  cacheHealth: HealthDeps['cache'];
  /** Only readiness tests pass it: with the in-memory queue there is no queue check. */
  queueHealth?: HealthDeps['queue'];
  corsOrigins: string[];
  devtools: boolean;
  /** Only tests of the ERP fault route pass it; the ERP must be an `UnstableErpService` sharing it. */
  erpFaults?: ErpFaultSettings;
  /** Only tests of the held-calls route pass it; the ERP must be an `UnstableErpService` sharing it. */
  erpHeldCalls?: ErpHeldCalls;
  telemetry: Telemetry;
};

type DefaultDeps = Omit<AppDeps, 'erp' | 'payments'> & { erp: FakeErpService; payments: FakePaymentGateway };

/** Short ERP timeout in tests: no test waits for the production default. */
const TEST_ERP_TIMEOUT_MS = 1_000;
/** Long fresh time in tests: a test about another behavior never sees the catalog expire mid-test. */
const TEST_CATALOG_CACHE_STRATEGY = {
  freshMs: 60_000,
  staleWhileRevalidateMs: 60_000,
  staleIfErrorMs: 3_600_000,
};

/**
 * Default database for tests that touch no data: answers the ping and fails with a clear message if a
 * repository tries to use it. Tests that read or write pass `database: await createTestDatabase()`.
 */
const databaseWithoutData: AppDeps['database'] = {
  ...healthyDatabase,
  db: new Proxy({} as AppDatabase, {
    get() {
      throw new Error('banco sem dados neste teste: passe `database` (createTestDatabase) no createTestApp');
    },
  }),
};

/** Infrastructure tests (e.g. readiness) pass only `ping`; the helper fills in `db`. */
type TestDatabase = AppDeps['database'] | { ping(): Promise<void> };

/** What a test may override: any dependency, with the database allowed to come without `db`. */
export type TestAppOverrides = Partial<Omit<AppDeps, 'database'>> & { database?: TestDatabase };

/** Defaults replaced by what the test passed, keeping the concrete type (e.g. `deps.erp.updateProduct`). */
export type TestAppDeps<TOverrides extends TestAppOverrides> = Omit<DefaultDeps, keyof TOverrides> &
  Omit<TOverrides, 'database'> & { database: AppDeps['database'] };

/**
 * Builds the app with the default integration-test dependencies; each test overrides only what matters
 * to it. A new `createUseCases` or `createApp` dependency changes only this helper. `client` sends the requests
 * (`client.get`, `client.post`); `app` is for tests that register a test route. `lines` holds the test
 * logger output (empty if the test passes its own `logger`); `spans` and `metric` read what the default
 * telemetry recorded. `useCases` serves tests that drive the
 * worker side (e.g. the order.placed consumer).
 */
export function createTestApp<TOverrides extends TestAppOverrides = Record<never, never>>(
  overrides?: TOverrides,
) {
  const { logger, lines } = createTestLogger();
  // A fresh meter provider per app: no test sees series recorded by another.
  const { telemetry, spans, metric } = createTestTelemetry();
  const defaults: DefaultDeps = {
    logger,
    database: databaseWithoutData,
    erp: new FakeErpService(),
    payments: new FakePaymentGateway(),
    paymentTimeoutMs: TEST_ERP_TIMEOUT_MS,
    paymentSettlementBatchSize: 50,
    erpCatalogTimeoutMs: TEST_ERP_TIMEOUT_MS,
    erpInvoiceTimeoutMs: TEST_ERP_TIMEOUT_MS,
    erpLookupTimeoutMs: TEST_ERP_TIMEOUT_MS,
    // No settle window: tests run cycles by hand, right after the ERP call they set up.
    reconciliation: { batchSize: 20, settleMs: 0, maxAttempts: 5, retry: { baseMs: 1_000, maxMs: 10_000 } },
    // Publishes nowhere: tests of the DLQ reprocess pass a MemoryQueue wired to the consumer.
    productSync: { timeoutMs: TEST_ERP_TIMEOUT_MS, batchSize: 100, maxPages: 20, overlapMs: 60_000 },
    erpOutageToleranceMs: 900_000,
    queue: { publish: async () => {} },
    opsPublishTimeoutMs: TEST_ERP_TIMEOUT_MS,
    // A fresh cache per app: no test sees entries cached by another.
    catalogCache: new MemoryCache({ maxEntries: 1_000 }),
    catalogCacheStrategy: TEST_CATALOG_CACHE_STRATEGY,
    cacheHealth: { driver: 'memory' },
    corsOrigins: ['*'],
    devtools: true,
    telemetry,
    meter: telemetry.meter,
    tracer: telemetry.tracer,
  };
  const database: AppDeps['database'] = { ...databaseWithoutData, ...overrides?.database };
  const merged = { ...defaults, ...overrides, database };
  const useCases = createUseCases({ ...merged, db: database.db });
  const app = createApp({
    logger: merged.logger,
    database,
    cacheHealth: merged.cacheHealth,
    queueHealth: merged.queueHealth,
    corsOrigins: merged.corsOrigins,
    devtools: merged.devtools,
    erpFaults: merged.erpFaults,
    erpHeldCalls: merged.erpHeldCalls,
    // Only when the ERP is the fake itself: a decorator or a double has no product to change.
    erpProducts: merged.erp instanceof FakeErpService ? merged.erp : undefined,
    syncProducts: useCases.syncProducts,
    telemetry: merged.telemetry,
    useCases,
  });
  return {
    app,
    client: createTestClient(app),
    lines,
    spans,
    metric,
    useCases,
    deps: merged as unknown as TestAppDeps<TOverrides>,
  };
}
