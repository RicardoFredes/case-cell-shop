import type { Config } from '@/config.js';
import { type Cache, createRedisCache, MemoryCache } from '@/infra/cache/index.js';
import { createDatabase, type Database, migrateDatabase } from '@/infra/database/client.js';
import { CATALOG_SEED, type ErpService, FakeErpService } from '@/infra/erp/index.js';
import { MemoryQueue, type Queue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { buildStockSeed, seedStock } from '@/modules/inventory/index.js';
import type { HealthDeps } from '@/shared/http/health.routes.js';

type Resource = { name: string; close(): Promise<void> };

export type Infra = {
  database: Database;
  catalogCache: Cache;
  /** What readiness reports about the cache; only Redis has a `ping` (the in-memory cache cannot be down). */
  cacheHealth: HealthDeps['cache'];
  erp: ErpService;
  /** Carries outbox events to the worker. In memory: the worker runs in the API process. */
  queue: Queue;
  /**
   * Closes every resource in reverse creation order, even if one fails. Resolves `false` when any
   * failed (each failure is logged), so the process can exit with an error code.
   */
  close(): Promise<boolean>;
};

/** Rejects if the database cannot be connected or migrated: the caller decides to exit (fail fast). */
export async function createInfra(config: Config, logger: Logger): Promise<Infra> {
  const resources: Resource[] = [];

  const database = await createDatabase({
    logger,
    url: config.DATABASE_URL,
    poolMax: config.DB_POOL_MAX,
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    pingTimeoutMs: config.DB_PING_TIMEOUT_MS,
  });
  resources.push({ name: 'db', close: () => database.close() });
  await migrateDatabase(database, logger);
  // In-memory PGlite starts empty and no external command can reach it, so this is the only case where the
  // API seeds on boot. With PostgreSQL (including production) the API never inserts data on boot; the demo uses `make seed`.
  if (database.driver === 'pglite') {
    const inserted = await seedStock(database, buildStockSeed(CATALOG_SEED));
    logger.info({ event: 'db.seeded', table: 'product_stock', inserted }, 'estoque de demonstração aplicado');
  }

  const { cache: catalogCache, health: cacheHealth } = createCatalogCache(config, logger, resources);

  // TODO: swap for the real ERP client once it exists; use cases depend only on the ErpService contract.
  const erp = new FakeErpService();

  // Created last so it closes first: the worker finishes its messages while database and cache are open.
  const queue = new MemoryQueue(logger);
  resources.push({ name: 'queue', close: () => queue.close() });

  return {
    database,
    catalogCache,
    cacheHealth,
    erp,
    queue,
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
