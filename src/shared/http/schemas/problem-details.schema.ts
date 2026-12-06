import { z } from '@hono/zod-openapi';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export const FieldErrorSchema = z
  .object({
    field: z.string().openapi({ example: 'items.0.quantity' }),
    message: z.string().openapi({ example: 'Deve ser maior que 0' }),
  })
  .openapi('FieldError');

/** Corpo de erro padrão (RFC 9457), com as extensões `code`, `requestId`, `correlationId` e `errors`. */
export const ProblemDetailsSchema = z
  .object({
    type: z.string().openapi({
      description: '`about:blank` para erros HTTP genéricos; tag URI estável para erros de domínio',
      example: 'tag:casecellshop.dev,2026:problem:out-of-stock',
    }),
    title: z.string().openapi({ example: 'Out Of Stock' }),
    status: z.number().int().openapi({ example: 409 }),
    detail: z.string().optional().openapi({ example: 'Estoque insuficiente para o produto p1' }),
    instance: z.string().optional().openapi({ example: '/checkout' }),
    code: z.string().openapi({ description: 'Código estável para o cliente decidir o comportamento' }),
    requestId: z.string().optional(),
    correlationId: z.string().optional(),
    errors: z.array(FieldErrorSchema).optional().openapi({ description: 'Só em erros de validação' }),
  })
  .openapi('ProblemDetails');

export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;
export type FieldError = z.infer<typeof FieldErrorSchema>;
