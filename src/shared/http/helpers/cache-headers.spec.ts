import { describe, expect, it } from 'vitest';
import { formatCacheStatus, formatServerTiming } from './cache-headers.js';

describe('formatCacheStatus', () => {
  it.each([
    [{ cache: 'app', hit: true, ttlSeconds: 0 }, 'app; hit; ttl=0'],
    [
      { cache: 'app', hit: true, ttlSeconds: -2, detail: 'stale-while-revalidate' },
      'app; hit; ttl=-2; detail=stale-while-revalidate',
    ],
    [{ cache: 'app', hit: false, fwd: 'miss' as const, ttlSeconds: 1 }, 'app; fwd=miss; ttl=1'],
    [{ cache: 'app', hit: false, fwd: 'stale' as const, ttlSeconds: 1 }, 'app; fwd=stale; ttl=1'],
  ])('formats %o as %s', (input, expected) => {
    // Act
    const header = formatCacheStatus(input);

    // Assert
    expect(header).toBe(expected);
  });
});

describe('formatServerTiming', () => {
  it('joins metrics with description and duration in milliseconds', () => {
    // Act
    const header = formatServerTiming([
      { name: 'cache', desc: 'miss' },
      { name: 'erp', durMs: 152.345 },
      { name: 'total', durMs: 158 },
    ]);

    // Assert
    expect(header).toBe('cache;desc="miss", erp;dur=152.3, total;dur=158.0');
  });
});
