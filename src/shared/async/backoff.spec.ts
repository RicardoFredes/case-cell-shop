import { describe, expect, it } from 'vitest';
import { backoffDelayMs } from './backoff.js';

const OPTIONS = { baseMs: 1_000, maxMs: 60_000 };

describe('backoffDelayMs', () => {
  it('never exceeds maxMs, however many attempts', () => {
    // Act
    const delay = backoffDelayMs(50, { ...OPTIONS, random: () => 0.999 });

    // Assert
    expect(delay).toBeLessThan(60_000);
  });

  it('returns zero when the jitter draws zero, allowing an immediate retry', () => {
    // Act
    const delay = backoffDelayMs(3, { ...OPTIONS, random: () => 0 });

    // Assert
    expect(delay).toBe(0);
  });

  it.each([
    [1, 500],
    [2, 1_000],
    [3, 2_000],
    [4, 4_000],
  ])('scales the exponential ceiling by the jitter on attempt %i', (attempt, expected) => {
    // Act
    const delay = backoffDelayMs(attempt, { ...OPTIONS, random: () => 0.5 });

    // Assert
    expect(delay).toBe(expected);
  });
});
