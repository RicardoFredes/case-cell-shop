import { describe, expect, it } from 'vitest';
import { isFinalStatus, type OrderStatus } from './order-status.js';

describe('isFinalStatus', () => {
  it.each<[OrderStatus, boolean]>([
    ['PENDING', false],
    ['RECONCILING', false],
    ['INVOICED', true],
    ['FAILED', true],
  ])('treats %s as final: %s', (status, expected) => {
    // Act
    const final = isFinalStatus(status);

    // Assert
    expect(final).toBe(expected);
  });
});
