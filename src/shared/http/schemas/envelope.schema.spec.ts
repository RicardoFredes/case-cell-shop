import { describe, expect, it } from 'vitest';
import { PaginationQuerySchema } from './envelope.schema.js';

describe('PaginationQuerySchema', () => {
  it.each([
    { page: '0' },
    { page: '-1' },
    { page: '1.5' },
    { limit: '0' },
    { limit: '101' },
    { limit: 'abc' },
  ])('rejects %o', (query) => {
    // Act
    const result = PaginationQuerySchema.safeParse(query);

    // Assert
    expect(result.success).toBe(false);
  });

  it('applies the defaults page=1 and limit=20', () => {
    // Arrange
    const query = {};

    // Act
    const parsed = PaginationQuerySchema.parse(query);

    // Assert
    expect(parsed).toEqual({ page: 1, limit: 20 });
  });

  it('coerces query strings into numbers', () => {
    // Arrange
    const query = { page: '3', limit: '50' };

    // Act
    const parsed = PaginationQuerySchema.parse(query);

    // Assert
    expect(parsed).toEqual({ page: 3, limit: 50 });
  });
});
