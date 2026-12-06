import { z } from 'zod';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export const FieldErrorSchema = z
  .object({
    field: z.string().meta({ example: 'items.0.quantity' }),
    message: z.string().meta({ example: 'Deve ser maior que 0' }),
  })
  .meta({ id: 'FieldError' });

/** Corpo de erro padrão (RFC 9457), com as extensões `code`, `requestId`, `correlationId` e `errors`. */
export const ProblemDetailsSchema = z
  .object({
    type: z.string().meta({
      description: '`about:blank` para erros HTTP genéricos; tag URI estável para erros de domínio',
      example: 'tag:casecellshop.dev,2026:problem:out-of-stock',
    }),
    title: z.string().meta({ example: 'Out Of Stock' }),
    status: z.number().int().meta({ example: 409 }),
    detail: z.string().optional().meta({ example: 'Estoque insuficiente para o produto p1' }),
    instance: z.string().optional().meta({ example: '/checkout' }),
    code: z.string().meta({ description: 'Código estável para o cliente decidir o comportamento' }),
    requestId: z.string().optional(),
    correlationId: z.string().optional(),
    errors: z.array(FieldErrorSchema).optional().meta({ description: 'Só em erros de validação' }),
  })
  .meta({ id: 'ProblemDetails' });

export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;
export type FieldError = z.infer<typeof FieldErrorSchema>;
