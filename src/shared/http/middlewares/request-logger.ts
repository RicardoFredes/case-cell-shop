import type { MiddlewareHandler } from 'hono';
import type { Logger } from '../../../infra/telemetry/logger.js';

// Health and readiness are polled every few seconds (Docker, orchestrator): log them at debug to avoid noise.
const QUIET_PATHS = new Set(['/health', '/ready']);

export function requestLogger(logger: Logger): MiddlewareHandler {
  return async (c, next) => {
    const start = performance.now();
    await next();

    const status = c.res.status;
    const fields = {
      event: 'http.request',
      method: c.req.method,
      path: c.req.path,
      route: c.req.routePath,
      status,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    };

    if (status >= 500) logger.error(fields, 'requisição falhou');
    else if (status >= 400) logger.warn(fields, 'requisição rejeitada');
    else if (QUIET_PATHS.has(c.req.path)) logger.debug(fields, 'requisição concluída');
    else logger.info(fields, 'requisição concluída');
  };
}
