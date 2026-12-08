import { z } from 'zod';

// The only place that reads process.env: the rest of the code receives validated, typed config.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  OTEL_SERVICE_NAME: z.string().default('case-cell-shop'),
  // Base OTLP/HTTP URL for traces (the exporter appends /v1/traces); unset keeps traces off.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  // Origins allowed to call the API from a browser, comma-separated; `*` allows any.
  CORS_ORIGINS: z
    .string()
    .default('*')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  // Without DATABASE_URL the app uses in-memory PGlite (dev without Docker, and tests).
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL deve ser uma URL postgres://')
    .optional(),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  DB_PING_TIMEOUT_MS: z.coerce.number().int().positive().default(1_000),
  // Storefront deadline for reading the ERP catalog; when exceeded the response is 503 (never a hung request).
  ERP_CATALOG_TIMEOUT_MS: z.coerce.number().int().positive().default(1_500),
  // Worker deadline for the ERP to issue the invoice; when exceeded the order goes to RECONCILING, never FAILED.
  ERP_INVOICE_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),
  // Reconciliation deadline for the ERP to say whether an order has an invoice; past it nothing is decided.
  ERP_LOOKUP_TIMEOUT_MS: z.coerce.number().int().positive().default(1_500),
  // Deadline of each payment gateway call; when exceeded nothing is decided and the call is repeated later.
  PAYMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),
  // Capture or cancel of authorized payments once the order ends: cycle interval and payments per cycle.
  PAYMENT_SETTLEMENT_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  PAYMENT_SETTLEMENT_BATCH_SIZE: z.coerce.number().int().positive().default(50),
  // With REDIS_URL the catalog cache is Redis (shared between instances); without it, in memory.
  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//, 'REDIS_URL deve ser uma URL redis:// ou rediss://')
    .optional(),
  // A slow Redis must not hold the storefront: past this, the command fails and the ERP answers.
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(200),
  REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(1_000),
  // In-memory cache only: the key includes the client-chosen page, so the number of keys is unbounded.
  CATALOG_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(1_000),
  // Outbox relay: how often it looks for pending events, how many per cycle, and the deadline per publish.
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().default(50),
  OUTBOX_PUBLISH_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
  // Outbox cleanup: how often it runs, how long a published event is kept, and rows per delete.
  OUTBOX_CLEANUP_INTERVAL_MS: z.coerce.number().int().positive().default(3_600_000),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().positive().default(7),
  OUTBOX_CLEANUP_BATCH_SIZE: z.coerce.number().int().positive().default(1_000),
  // Queue retry: deliveries before the DLQ (first one included) and the backoff bounds. With the defaults
  // the delays are up to 1, 2, 4 and 8 s (full jitter), about 15 s in the worst case.
  QUEUE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  QUEUE_RETRY_BASE_MS: z.coerce.number().int().positive().default(1_000),
  QUEUE_RETRY_MAX_MS: z.coerce.number().int().positive().default(30_000),
  // Reconciliation of orders with an unknown invoice outcome. The settle window is the minimum age of the
  // last ERP call before the order is checked: the ERP may finish a call after our timeout, and checking
  // too soon would invoice twice. It is also the lease of a cycle, so it must exceed ERP_INVOICE_TIMEOUT_MS.
  RECONCILIATION_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  RECONCILIATION_BATCH_SIZE: z.coerce.number().int().positive().default(20),
  RECONCILIATION_SETTLE_MS: z.coerce.number().int().positive().default(30_000),
  RECONCILIATION_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RECONCILIATION_RETRY_BASE_MS: z.coerce.number().int().positive().default(30_000),
  RECONCILIATION_RETRY_MAX_MS: z.coerce.number().int().positive().default(600_000),
  // Product sync: the worker mirrors the ERP stock and price into the store database, reading only what
  // changed since the last cycle. The interval is how stale checkout prices and stock normally are; the
  // overlap is how far back each cycle reads again.
  PRODUCT_SYNC_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  PRODUCT_SYNC_BATCH_SIZE: z.coerce.number().int().positive().default(100),
  PRODUCT_SYNC_MAX_PAGES: z.coerce.number().int().positive().default(20),
  PRODUCT_SYNC_OVERLAP_MS: z.coerce.number().int().nonnegative().default(60_000),
  ERP_SYNC_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),
  // How long the store keeps selling on the mirror without a successful sync (ERP down, or the worker
  // stopped); past it checkout answers 503.
  ERP_OUTAGE_TOLERANCE_MS: z.coerce.number().int().positive().default(900_000),
  // Operations: deadline to publish a DLQ message again; past it the message stays pending in the DLQ.
  OPS_PUBLISH_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
  // With RABBITMQ_URL the queue is RabbitMQ and the worker runs in its own process (src/worker.ts); without
  // it the queue is in memory and the worker runs inside the API.
  RABBITMQ_URL: z
    .string()
    .regex(/^amqps?:\/\//, 'RABBITMQ_URL deve ser uma URL amqp:// ou amqps://')
    .optional(),
  // Unacknowledged messages per worker, which is also how many handlers run at once.
  RABBITMQ_PREFETCH: z.coerce.number().int().positive().default(5),
  RABBITMQ_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
  // Deadline to move a failed message to its wait queue; past it the broker delivers the message again.
  RABBITMQ_PUBLISH_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
  // Redeliveries without an ack (a worker that crashes on the message) before the broker parks it.
  // Part of the queue declaration: changing it requires deleting the queue on the broker.
  RABBITMQ_DELIVERY_LIMIT: z.coerce.number().int().positive().default(10),
  // Port of the worker's own HTTP (health, readiness, metrics, ERP devtools).
  WORKER_PORT: z.coerce.number().int().positive().default(3002),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty variable (e.g. `${VAR:-}` in docker-compose) counts as unset and falls back to the default.
  const defined = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  return envSchema.parse(defined);
}
