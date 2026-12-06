import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';

const HealthResponse = z
  .object({
    status: z.literal('ok'),
    uptimeSeconds: z.number().openapi({ example: 42.1 }),
  })
  .openapi('HealthResponse');

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['infra'],
  summary: 'Verifica se o serviço está de pé',
  responses: {
    200: {
      description: 'Serviço saudável',
      content: { 'application/json': { schema: HealthResponse } },
    },
  },
});

export function createApp() {
  const app = new OpenAPIHono();

  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const, uptimeSeconds: process.uptime() }, 200));

  app.doc31('/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: 'CaseCellShop API',
      version: '0.1.0',
      description: 'Vitrine com cache, checkout assíncrono e acompanhamento de pedidos.',
    },
  });
  app.get('/docs', Scalar({ url: '/openapi.json' }));

  return app;
}

export type App = ReturnType<typeof createApp>;
