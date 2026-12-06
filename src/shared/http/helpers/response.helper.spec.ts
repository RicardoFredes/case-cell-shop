import { describe, expect, it } from 'vitest';
import { buildPaginationMeta } from './response.helper.js';

describe('buildPaginationMeta', () => {
  it('page past the end: no next, has previous', () => {
    // Arrange
    const input = { page: 10, limit: 20, totalItems: 142 };

    // Act
    const meta = buildPaginationMeta(input);

    // Assert
    expect(meta).toMatchObject({ totalPages: 8, hasNextPage: false, hasPreviousPage: true });
  });

  it('empty list: zero pages, no next or previous', () => {
    // Arrange
    const input = { page: 1, limit: 20, totalItems: 0 };

    // Act
    const meta = buildPaginationMeta(input);

    // Assert
    expect(meta).toEqual({
      page: 1,
      limit: 20,
      totalItems: 0,
      totalPages: 0,
      hasNextPage: false,
      hasPreviousPage: false,
    });
  });

  it('total is an exact multiple of the limit', () => {
    // Arrange
    const input = { page: 2, limit: 10, totalItems: 20 };

    // Act
    const meta = buildPaginationMeta(input);

    // Assert
    expect(meta).toMatchObject({ totalPages: 2, hasNextPage: false });
  });

  it('last page (partial)', () => {
    // Arrange
    const input = { page: 8, limit: 20, totalItems: 142 };

    // Act
    const meta = buildPaginationMeta(input);

    // Assert
    expect(meta).toMatchObject({ totalPages: 8, hasNextPage: false, hasPreviousPage: true });
  });

  it('middle page', () => {
    // Arrange
    const input = { page: 4, limit: 20, totalItems: 142 };

    // Act
    const meta = buildPaginationMeta(input);

    // Assert
    expect(meta).toMatchObject({ hasNextPage: true, hasPreviousPage: true });
  });

  it('first page of many', () => {
    // Arrange
    const input = { page: 1, limit: 20, totalItems: 142 };

    // Act
    const meta = buildPaginationMeta(input);

    // Assert
    expect(meta).toEqual({
      page: 1,
      limit: 20,
      totalItems: 142,
      totalPages: 8,
      hasNextPage: true,
      hasPreviousPage: false,
    });
  });
});
