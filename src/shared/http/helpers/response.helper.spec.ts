import { describe, expect, it } from 'vitest';
import { buildPaginationMeta } from './response.helper.js';

describe('buildPaginationMeta', () => {
  it('first page of many', () => {
    expect(buildPaginationMeta({ page: 1, limit: 20, totalItems: 142 })).toEqual({
      page: 1,
      limit: 20,
      totalItems: 142,
      totalPages: 8,
      hasNextPage: true,
      hasPreviousPage: false,
    });
  });

  it('middle page', () => {
    expect(buildPaginationMeta({ page: 4, limit: 20, totalItems: 142 })).toMatchObject({
      hasNextPage: true,
      hasPreviousPage: true,
    });
  });

  it('last page (partial)', () => {
    expect(buildPaginationMeta({ page: 8, limit: 20, totalItems: 142 })).toMatchObject({
      totalPages: 8,
      hasNextPage: false,
      hasPreviousPage: true,
    });
  });

  it('total is an exact multiple of the limit', () => {
    expect(buildPaginationMeta({ page: 2, limit: 10, totalItems: 20 })).toMatchObject({
      totalPages: 2,
      hasNextPage: false,
    });
  });

  it('empty list: zero pages, no next or previous', () => {
    expect(buildPaginationMeta({ page: 1, limit: 20, totalItems: 0 })).toEqual({
      page: 1,
      limit: 20,
      totalItems: 0,
      totalPages: 0,
      hasNextPage: false,
      hasPreviousPage: false,
    });
  });

  it('page past the end: no next, has previous', () => {
    expect(buildPaginationMeta({ page: 10, limit: 20, totalItems: 142 })).toMatchObject({
      totalPages: 8,
      hasNextPage: false,
      hasPreviousPage: true,
    });
  });
});
