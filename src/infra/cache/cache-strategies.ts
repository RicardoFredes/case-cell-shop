/**
 * How long a cached value is fresh, and how long it may still be served stale: while a background
 * refresh runs (`staleWhileRevalidateMs`) or while the origin is failing (`staleIfErrorMs`). Both stale
 * windows start when the value stops being fresh. Policy lives in code, next to the code that relies on it.
 */
export type CacheStrategy = {
  freshMs: number;
  staleWhileRevalidateMs: number;
  staleIfErrorMs: number;
};

const ONE_DAY_MS = 86_400_000;

/**
 * `short` for data that changes often (prices), `long` for data that rarely changes. Fresh and
 * stale-while-revalidate times follow Shopify Hydrogen's CacheShort/CacheLong; the 24 h stale-if-error
 * follows Fastly's documented example.
 */
export const CACHE_STRATEGIES = {
  short: { freshMs: 1_000, staleWhileRevalidateMs: 9_000, staleIfErrorMs: ONE_DAY_MS },
  long: { freshMs: 3_600_000, staleWhileRevalidateMs: 82_800_000, staleIfErrorMs: ONE_DAY_MS },
} as const satisfies Record<string, CacheStrategy>;

/** Spacing between refresh attempts after the origin failed (exponential backoff with full jitter). */
export const CACHE_REFRESH_BACKOFF = { baseMs: 1_000, maxMs: 60_000 } as const;

/** TTL for the stored entry: the cache drops it once no stale window can use it anymore. */
export function cacheEntryTtlMs({ freshMs, staleWhileRevalidateMs, staleIfErrorMs }: CacheStrategy): number {
  return freshMs + Math.max(staleWhileRevalidateMs, staleIfErrorMs);
}
