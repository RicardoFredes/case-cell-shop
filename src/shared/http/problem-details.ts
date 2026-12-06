import { z } from '@hono/zod-openapi';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Corpo de erro padrão (RFC 9457), com extensões `code` e `requestId`. */
export const ProblemDetailsSchema = z
  .object({
    type: z.string().openapi({ example: 'about:blank' }),
    title: z.string().openapi({ example: 'Not Found' }),
    status: z.number().int().openapi({ example: 404 }),
    detail: z.string().optional().openapi({ example: 'Pedido não encontrado' }),
    instance: z.string().optional().openapi({ example: '/orders/123/status' }),
    code: z.string().openapi({ example: 'NOT_FOUND' }),
    requestId: z.string().optional(),
    errors: z.unknown().optional().openapi({ description: 'Detalhes de validação, quando houver' }),
  })
  .openapi('ProblemDetails');

export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;
