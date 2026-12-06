import { describe, expect, it } from 'vitest';
import { buildPaginationMeta } from '../../src/shared/http/helpers/response.helper.js';
import { PaginationQuerySchema } from '../../src/shared/http/schemas/envelope.schema.js';

describe('buildPaginationMeta', () => {
  it('primeira página de várias', () => {
    expect(buildPaginationMeta({ page: 1, limit: 20, totalItems: 142 })).toEqual({
      page: 1,
      limit: 20,
      totalItems: 142,
      totalPages: 8,
      hasNextPage: true,
      hasPreviousPage: false,
    });
  });

  it('página do meio', () => {
    expect(buildPaginationMeta({ page: 4, limit: 20, totalItems: 142 })).toMatchObject({
      hasNextPage: true,
      hasPreviousPage: true,
    });
  });

  it('última página (incompleta)', () => {
    expect(buildPaginationMeta({ page: 8, limit: 20, totalItems: 142 })).toMatchObject({
      totalPages: 8,
      hasNextPage: false,
      hasPreviousPage: true,
    });
  });

  it('total múltiplo exato do limite', () => {
    expect(buildPaginationMeta({ page: 2, limit: 10, totalItems: 20 })).toMatchObject({
      totalPages: 2,
      hasNextPage: false,
    });
  });

  it('lista vazia: zero páginas, sem próxima nem anterior', () => {
    expect(buildPaginationMeta({ page: 1, limit: 20, totalItems: 0 })).toEqual({
      page: 1,
      limit: 20,
      totalItems: 0,
      totalPages: 0,
      hasNextPage: false,
      hasPreviousPage: false,
    });
  });

  it('página além do fim: sem próxima, com anterior', () => {
    expect(buildPaginationMeta({ page: 10, limit: 20, totalItems: 142 })).toMatchObject({
      totalPages: 8,
      hasNextPage: false,
      hasPreviousPage: true,
    });
  });
});

describe('PaginationQuerySchema', () => {
  it('aplica os defaults page=1 e limit=20', () => {
    expect(PaginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
  });

  it('converte strings da query em números', () => {
    expect(PaginationQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });
  });

  it.each([
    { page: '0' },
    { page: '-1' },
    { page: '1.5' },
    { limit: '0' },
    { limit: '101' },
    { limit: 'abc' },
  ])('rejeita %o', (query) => {
    expect(PaginationQuerySchema.safeParse(query).success).toBe(false);
  });
});
