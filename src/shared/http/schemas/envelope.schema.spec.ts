import { describe, expect, it } from 'vitest';
import { PaginationQuerySchema } from './envelope.schema.js';

describe('PaginationQuerySchema', () => {
  it('applies the defaults page=1 and limit=20', () => {
    expect(PaginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
  });

  it('coerces query strings into numbers', () => {
    expect(PaginationQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });
  });

  it.each([
    { page: '0' },
    { page: '-1' },
    { page: '1.5' },
    { limit: '0' },
    { limit: '101' },
    { limit: 'abc' },
  ])('rejects %o', (query) => {
    expect(PaginationQuerySchema.safeParse(query).success).toBe(false);
  });
});
