import { describe, expect, it } from 'vitest';
import { formatBrl } from './currency.js';

// Intl separates the symbol with a non-breaking space.
const NBSP = ' ';

describe('formatBrl', () => {
  it.each([
    [4990, `R$${NBSP}49,90`],
    [0, `R$${NBSP}0,00`],
    [5, `R$${NBSP}0,05`],
    [123456789, `R$${NBSP}1.234.567,89`],
  ])('formats %i cents as %s', (cents, expected) => {
    // Act
    const result = formatBrl(cents);

    // Assert
    expect(result).toBe(expected);
  });
});
