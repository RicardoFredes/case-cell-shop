import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import type { Logger } from '@/infra/telemetry/logger.js';
import { AppError } from '@/shared/errors/index.js';
import { CORRELATION_ID_HEADER, REQUEST_ID_HEADER } from './middlewares/request-context.js';
import { PROBLEM_CONTENT_TYPE, ProblemDetailsSchema } from './schemas/problem-details.schema.js';

export type HealthDeps = {
  logger: Logger;
  /** Readiness depends on it: down means 503. */
  database: { driver: 'pg' | 'pglite'; ping(): Promise<void> };
  /**
   * Reported but never fails readiness: without the cache the storefront still answers from the ERP, and
   * failing every instance at once on a shared Redis would take the whole service down. `ping` only exists
   * for an external cache; the in-memory one cannot be down.
   */
  cache: { driver: 'redis' | 'memory'; ping?(): Promise<void> };
  /**
   * Reported but never fails readiness: checkout writes to the outbox, so with the broker down the events
   * only pile up until it is back. Only a broker is checked; the in-memory queue falls with the process.
   */
  queue?: { driver: 'rabbitmq'; connected(): boolean };
};

const traceHeaders = {
  [REQUEST_ID_HEADER]: { description: 'ID desta requisição', schema: { type: 'string' as const } },
  [CORRELATION_ID_HEADER]: {
    description: 'ID da jornada entre serviços (ecoado do cliente ou gerado)',
    schema: { type: 'string' as const },
  },
};

const HealthResponse = z
  .object({
    status: z.literal('ok'),
    uptimeSeconds: z.number().meta({ example: 42.1 }),
  })
  .meta({ id: 'HealthResponse' });

const ReadinessChecksSchema = z
  .object({
    database: z.object({
      driver: z.enum(['pg', 'pglite']),
      status: z.enum(['ok', 'down']).meta({ description: '`down` deixa o serviço fora do ar (503)' }),
    }),
    cache: z.object({
      driver: z.enum(['redis', 'memory']),
      status: z.enum(['ok', 'degraded']).meta({
        description: '`degraded`: a vitrine segue direto do ERP, sem cache; a readiness continua 200',
      }),
    }),
    queue: z
      .object({
        driver: z.enum(['rabbitmq']),
        status: z.enum(['ok', 'degraded']).meta({
          description: '`degraded`: os pedidos ficam no outbox até o broker voltar; a readiness continua 200',
        }),
      })
      .optional()
      .meta({ description: 'Só com RabbitMQ; a fila em memória cai junto com o processo' }),
  })
  .meta({ id: 'ReadinessChecks' });

type ReadinessChecks = z.infer<typeof ReadinessChecksSchema>;

const ReadyResponse = z
  .object({ status: z.literal('ready'), checks: ReadinessChecksSchema })
  .meta({ id: 'ReadyResponse' });

const NotReadyProblemSchema = ProblemDetailsSchema.extend({ checks: ReadinessChecksSchema }).meta({
  id: 'NotReadyProblem',
});

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['infra'],
  summary: 'Liveness: o processo está de pé',
  responses: {
    200: {
      description: 'Processo vivo',
      headers: traceHeaders,
      content: { 'application/json': { schema: HealthResponse } },
    },
  },
});

const readyRoute = createRoute({
  method: 'get',
  path: '/ready',
  tags: ['infra'],
  summary: 'Readiness: o serviço consegue atender (banco respondendo; cache só informativo)',
  responses: {
    200: {
      description: 'Pronto para receber tráfego',
      headers: traceHeaders,
      content: { 'application/json': { schema: ReadyResponse } },
    },
    503: {
      description: 'Banco indisponível; `checks` traz o estado de cada dependência',
      content: { [PROBLEM_CONTENT_TYPE]: { schema: NotReadyProblemSchema } },
    },
  },
});

/** No envelope: the consumer is the infrastructure, not API clients. */
export function registerHealthRoutes(app: OpenAPIHono, { logger, database, cache, queue }: HealthDeps): void {
  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const, uptimeSeconds: process.uptime() }, 200));

  app.openapi(readyRoute, async (c) => {
    // Both probes run in parallel and never reject, so neither can leave an unhandled rejection.
    const [databaseCheck, cacheCheck] = await Promise.all([
      checkDatabase(database, logger),
      checkCache(cache, logger),
    ]);
    const checks: ReadinessChecks = {
      database: databaseCheck.check,
      cache: cacheCheck,
      ...(queue && { queue: checkQueue(queue, logger) }),
    };
    if (databaseCheck.check.status === 'down') {
      throw new AppError('Banco de dados indisponível', {
        code: 'NOT_READY',
        status: 503,
        cause: databaseCheck.err,
        extensions: { checks },
      });
    }
    return c.json({ status: 'ready' as const, checks }, 200);
  });
}

async function checkDatabase(database: HealthDeps['database'], logger: Logger) {
  const { driver } = database;
  try {
    await database.ping();
    return { check: { driver, status: 'ok' as const } };
  } catch (err) {
    logger.warn({ event: 'readiness.failed', check: 'database', driver, err }, 'banco indisponível');
    return { check: { driver, status: 'down' as const }, err };
  }
}

// TODO: emit a `cache.up` gauge (attribute `driver`) with the observability metrics: the OpenTelemetry
// httpcheck receiver only reads the status code, which stays 200 when the cache is degraded.
async function checkCache(cache: HealthDeps['cache'], logger: Logger): Promise<ReadinessChecks['cache']> {
  const { driver } = cache;
  if (!cache.ping) return { driver, status: 'ok' };
  try {
    await cache.ping();
    return { driver, status: 'ok' };
  } catch (err) {
    logger.warn(
      { event: 'readiness.degraded', check: 'cache', driver, err },
      'cache indisponível; vitrine segue sem cache',
    );
    return { driver, status: 'degraded' };
  }
}

function checkQueue(queue: NonNullable<HealthDeps['queue']>, logger: Logger): ReadinessChecks['queue'] {
  const { driver } = queue;
  if (queue.connected()) return { driver, status: 'ok' };
  logger.warn(
    { event: 'readiness.degraded', check: 'queue', driver },
    'broker indisponível; pedidos ficam no outbox até ele voltar',
  );
  return { driver, status: 'degraded' };
}
