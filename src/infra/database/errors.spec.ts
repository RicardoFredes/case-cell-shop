import { describe, expect, it } from 'vitest';
import { isUniqueViolation } from './errors.js';

describe('isUniqueViolation', () => {
  it.each([
    ['a non-object', 'boom'],
    ['an error without code', new Error('boom')],
    ['another Postgres code', Object.assign(new Error('boom'), { code: '23503' })],
  ])('returns false for %s', (_case, err) => {
    // Act
    const result = isUniqueViolation(err);

    // Assert
    expect(result).toBe(false);
  });

  it('returns true for a driver error with code 23505', () => {
    // Act
    const result = isUniqueViolation(Object.assign(new Error('duplicate'), { code: '23505' }));

    // Assert
    expect(result).toBe(true);
  });

  it('finds the code in the cause chain of a wrapped error', () => {
    // Arrange
    const driverError = Object.assign(new Error('duplicate'), { code: '23505' });
    const wrapped = new Error('query failed', { cause: new Error('inner', { cause: driverError }) });

    // Act
    const result = isUniqueViolation(wrapped);

    // Assert
    expect(result).toBe(true);
  });
});
