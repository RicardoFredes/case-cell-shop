import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';

export const METRICS_PATH = '/metrics';
const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export type MetricsDeps = {
  /** Never rejects because of a dependency: a gauge that cannot read is left out of the scrape. */
  collectMetrics(): Promise<string>;
};

const metricsRoute = createRoute({
  method: 'get',
  path: METRICS_PATH,
  tags: ['infra'],
  summary: 'Métricas no formato de exposição do Prometheus',
  responses: {
    200: {
      description: 'Séries atuais; os atributos têm só valores de conjunto fechado',
      content: { 'text/plain': { schema: z.string() } },
    },
  },
});

/** No envelope: the consumer is the Prometheus scraper, not API clients. */
export function registerMetricsRoutes(app: OpenAPIHono, { collectMetrics }: MetricsDeps): void {
  // Passed as an argument: a header set before `c.text` is replaced by its plain `text/plain`.
  app.openapi(metricsRoute, async (c) =>
    c.text(await collectMetrics(), 200, { 'content-type': PROMETHEUS_CONTENT_TYPE }),
  );
}
