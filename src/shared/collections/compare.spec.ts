import { describe, expect, it } from 'vitest';
import { compareStrings } from './compare.js';

describe('compareStrings', () => {
  it.each([
    ['a', 'b', -1],
    ['b', 'a', 1],
    ['a', 'a', 0],
    ['Z', 'a', -1],
  ])('compares %s with %s as %i', (a, b, expected) => {
    // Act
    const result = compareStrings(a, b);

    // Assert
    expect(result).toBe(expected);
  });

  it('sorts ids in the same order regardless of input order', () => {
    // Act
    const forward = ['case-b', 'case-a', 'case-c'].sort(compareStrings);
    const backward = ['case-c', 'case-a', 'case-b'].sort(compareStrings);

    // Assert
    expect(forward).toEqual(['case-a', 'case-b', 'case-c']);
    expect(backward).toEqual(forward);
  });
});
