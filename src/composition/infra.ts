import { seedDemoStock } from '@/composition/demo-seed.js';
import type { Config } from '@/config.js';
import { type Cache, createRedisCache, MemoryCache } from '@/infra/cache/index.js';
import { createDatabase, type Database, migrateDatabase } from '@/infra/database/client.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import {
  ErpFaultSettings,
  ErpHeldCalls,
  type ErpService,
  FakeErpService,
  ObservedErpService,
  UnstableErpService,
} from '@/infra/erp/index.js';
import { FakePaymentGateway, type PaymentGateway } from '@/infra/payment/index.js';
import { MemoryQueue, type Queue, RabbitQueue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { createTelemetry, type Telemetry } from '@/infra/telemetry/telemetry.js';
import type { HealthDeps } from '@/shared/http/health.routes.js';

type Resource = { name: string; close(): Promise<void> };

export type Infra = {
  /** Created first and closed last, so every other resource can record until it closes. */
  telemetry: Telemetry;
  database: Database;
  catalogCache: Cache;
  /** What readiness reports about the cache; only Redis has a `ping` (the in-memory cache cannot be down). */
  cacheHealth: HealthDeps['cache'];
  erp: ErpService;
  /** Payment gateway of the store; a fake that always approves, since the challenge has no real payment. */
  payments: PaymentGateway;
  /** Runtime control of the simulated ERP faults; only outside production, where the devtools route exists. */
  erpFaults?: ErpFaultSettings;
  /** ERP calls held until someone picks their outcome by hand; only outside production, like `erpFaults`. */
  erpHeldCalls?: ErpHeldCalls;
  /** The simulated ERP itself, for the devtools route that changes a product; only outside production. */
  erpProducts?: FakeErpService;
  /**
   * Carries outbox events to the worker. In memory the worker must run in the API process; with RabbitMQ it
   * runs in its own (src/worker.ts), and the API only publishes.
   */
  queue: Queue;
  queueDriver: 'memory' | 'rabbitmq';
  /** What readiness reports about the queue; only a broker can be down while the process is up. */
  queueHealth?: HealthDeps['queue'];
  /**
   * Closes every resource in reverse creation order, even if one fails. Resolves `false` when any
   * failed (each failure is logged), so the process can exit with an error code.
   */
  close(): Promise<boolean>;
};

export type CreateInfraOptions = {
  /**
   * Applies the pending migrations on boot. Only the API migrates: the worker counts on a migrated database,
   * so replicas never race to migrate.
   */
  migrate?: boolean;
};

/** Rejects if the database cannot be connected or migrated: the caller decides to exit (fail fast). */
export async function createInfra(
  config: Config,
  logger: Logger,
  { migrate = true }: CreateInfraOptions = {},
): Promise<Infra> {
  const resources: Resource[] = [];

  const telemetry = createTelemetry({
    serviceName: config.OTEL_SERVICE_NAME,
    otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
    logger,
  });
  resources.push({ name: 'telemetry', close: () => telemetry.shutdown() });

  const database = await createDatabase({
    logger,
    url: config.DATABASE_URL,
    poolMax: config.DB_POOL_MAX,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    pingTimeoutMs: config.DB_PING_TIMEOUT_MS,
  });
  resources.push({ name: 'db', close: () => database.close() });
  if (migrate) await migrateDatabase(database, logger);
  // In-memory PGlite starts empty and no external command can reach it, so this is the only case where the
  // API seeds on boot. With PostgreSQL (including production) the API never inserts data on boot; the demo uses `make seed`.
  if (database.driver === 'pglite') await seedDemoStock(database, logger);

  const { cache: catalogCache, health: cacheHealth } = createCatalogCache(config, logger, resources);

  const { erp, erpFaults, erpHeldCalls, erpProducts } = createErp(config, logger, telemetry);

  // Created last so it closes first: the worker finishes its messages while database and cache are open.
  const { queue, queueDriver, queueHealth } = createQueue(config, logger, telemetry, database);
  resources.push({ name: 'queue', close: () => queue.close() });

  return {
    telemetry,
    database,
    catalogCache,
    cacheHealth,
    erp,
    payments: new FakePaymentGateway(),
    erpFaults,
    erpHeldCalls,
    erpProducts,
    queue,
    queueDriver,
    queueHealth,
    close: async () => {
      let ok = true;
      for (const resource of resources.toReversed()) {
        try {
          await resource.close();
        } catch (err) {
          ok = false;
          logger.error({ event: `${resource.name}.close_failed`, err }, `erro ao fechar ${resource.name}`);
        }
      }
      return ok;
    },
  };
}

/** Failed messages get a retry with backoff; the ones that give up are kept in the database (DLQ). */
function createQueue(
  config: Config,
  logger: Logger,
  { meter, tracer }: Telemetry,
  database: Database,
): Pick<Infra, 'queue' | 'queueDriver' | 'queueHealth'> {
  const queueDriver = config.RABBITMQ_URL ? 'rabbitmq' : 'memory';
  logger.info({ event: 'queue.selected', driver: queueDriver }, 'fila de mensagens');
  const shared = {
    logger,
    retry: {
      maxAttempts: config.QUEUE_MAX_ATTEMPTS,
      baseDelayMs: config.QUEUE_RETRY_BASE_MS,
      maxDelayMs: config.QUEUE_RETRY_MAX_MS,
    },
    deadLetters: new DrizzleDeadLetterStore(database.db),
    meter,
    tracer,
  };
  if (!config.RABBITMQ_URL) return { queue: new MemoryQueue(shared), queueDriver: 'memory' };

  const queue = new RabbitQueue({
    ...shared,
    url: config.RABBITMQ_URL,
    prefetch: config.RABBITMQ_PREFETCH,
    connectTimeoutMs: config.RABBITMQ_CONNECT_TIMEOUT_MS,
    publishTimeoutMs: config.RABBITMQ_PUBLISH_TIMEOUT_MS,
    deliveryLimit: config.RABBITMQ_DELIVERY_LIMIT,
  });
  return {
    queue,
    queueDriver: 'rabbitmq',
    queueHealth: { driver: 'rabbitmq', connected: () => queue.connected() },
  };
}

// TODO: swap for the real ERP client once it exists; use cases depend only on the ErpService contract.
function createErp(
  config: Config,
  logger: Logger,
  { meter, tracer }: Telemetry,
): Pick<Infra, 'erp' | 'erpFaults' | 'erpHeldCalls' | 'erpProducts'> {
  const fake = new FakeErpService();
  // Outermost, so simulated faults and held calls are measured like real ones.
  const observed = (inner: ErpService) => new ObservedErpService({ inner, meter, tracer });
  if (config.NODE_ENV === 'production') return { erp: observed(fake) };
  // Always wrapped outside production: healthy, it only passes calls through, and the devtools routes can
  // turn faults on without a restart.
  const erpFaults = new ErpFaultSettings({ logger });
  const erpHeldCalls = new ErpHeldCalls({ logger });
  return {
    erp: observed(
      new UnstableErpService({ inner: fake, faults: erpFaults, heldCalls: erpHeldCalls, logger }),
    ),
    erpFaults,
    erpHeldCalls,
    erpProducts: fake,
  };
}

/** Redis when configured (shared between instances); the in-memory cache serves dev and a single instance. */
function createCatalogCache(
  config: Config,
  logger: Logger,
  resources: Resource[],
): { cache: Cache; health: HealthDeps['cache'] } {
  logger.info({ event: 'cache.selected', driver: config.REDIS_URL ? 'redis' : 'memory' }, 'cache da vitrine');
  if (!config.REDIS_URL) {
    return {
      cache: new MemoryCache({ maxEntries: config.CATALOG_CACHE_MAX_ENTRIES }),
      health: { driver: 'memory' },
    };
  }

  const redis = createRedisCache({
    url: config.REDIS_URL,
    commandTimeoutMs: config.REDIS_COMMAND_TIMEOUT_MS,
    connectTimeoutMs: config.REDIS_CONNECT_TIMEOUT_MS,
    logger,
  });
  resources.push({ name: 'cache', close: redis.close });
  return { cache: redis.cache, health: { driver: 'redis', ping: () => redis.cache.ping() } };
}
