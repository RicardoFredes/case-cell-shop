import { LRUCache } from 'lru-cache';
import type { Cache } from './cache.js';

type MemoryCacheOptions = {
  /** Upper bound on entries: keys come from client input (e.g. `page`), so the key space is unbounded. */
  maxEntries: number;
  now?: () => number;
};

/**
 * In-process cache for tests, local dev and single-instance runs; production uses Redis behind the same
 * contract. Values are stored as JSON, like Redis does, so callers never share a mutable object with the
 * cache and a non-JSON value fails here rather than only in production.
 */
export class MemoryCache implements Cache {
  private readonly entries: LRUCache<string, string>;

  constructor({ maxEntries, now = () => performance.now() }: MemoryCacheOptions) {
    // ttlResolution 0 reads the clock on every check, so an injected clock is honored exactly. lru-cache
    // treats a start time of 0 as "no TTL", so the clock is shifted by 1 ms; only differences matter.
    this.entries = new LRUCache<string, string>({
      max: maxEntries,
      perf: { now: () => now() + 1 },
      ttlResolution: 0,
    });
  }

  async get<T>(key: string): Promise<T | undefined> {
    const raw = this.entries.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
    this.entries.set(key, JSON.stringify(value), { ttl: ttlMs });
  }
}
