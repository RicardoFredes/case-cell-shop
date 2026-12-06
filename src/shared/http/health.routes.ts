import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import type { Logger } from '../../infra/telemetry/logger.js';
import { AppError } from '../errors/index.js';
import { CORRELATION_ID_HEADER, REQUEST_ID_HEADER } from './middlewares/request-context.js';
import { problemResponse } from './openapi/responses.js';

export type HealthDeps = {
  logger: Logger;
  /** Só o necessário para a readiness: o banco responde? */
  database: { ping(): Promise<void> };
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

const ReadyResponse = z
  .object({
    status: z.literal('ready'),
    checks: z.object({ database: z.literal('ok') }),
  })
  .meta({ id: 'ReadyResponse' });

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
  summary: 'Readiness: o serviço consegue atender (banco respondendo)',
  responses: {
    200: {
      description: 'Pronto para receber tráfego',
      headers: traceHeaders,
      content: { 'application/json': { schema: ReadyResponse } },
    },
    503: problemResponse('Dependência indisponível'),
  },
});

/** `/health` (liveness) e `/ready` (readiness). Sem envelope: quem consome é a infraestrutura. */
export function registerHealthRoutes(app: OpenAPIHono, { logger, database }: HealthDeps): void {
  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const, uptimeSeconds: process.uptime() }, 200));

  app.openapi(readyRoute, async (c) => {
    try {
      await database.ping();
    } catch (err) {
      logger.warn({ event: 'readiness.failed', check: 'database', err }, 'banco indisponível');
      throw new AppError('Banco de dados indisponível', { code: 'NOT_READY', status: 503, cause: err });
    }
    return c.json({ status: 'ready' as const, checks: { database: 'ok' as const } }, 200);
  });
}
