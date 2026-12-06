export type CacheStatusInput = {
  /** Identifies the cache that handled the request. */
  cache: string;
  /** Served from the cache without going to the origin. */
  hit: boolean;
  /** Why the request went to the origin: no entry (`miss`) or an entry too old to serve (`stale`). */
  fwd?: 'miss' | 'stale';
  /** Fresh time left, in seconds; negative once stale. */
  ttlSeconds: number;
  detail?: string;
};

/**
 * `Cache-Status` (RFC 9211): standard header to report how a cache handled the request, the same role as
 * the vendor `X-Cache` / `CF-Cache-Status` headers. Parameter values come from code, never from the client.
 */
export function formatCacheStatus({ cache, hit, fwd, ttlSeconds, detail }: CacheStatusInput): string {
  return [cache, hit && 'hit', fwd && `fwd=${fwd}`, `ttl=${ttlSeconds}`, detail && `detail=${detail}`]
    .filter(Boolean)
    .join('; ');
}

type ServerTimingMetric = { name: string; durMs?: number; desc?: string };

/** `Server-Timing` (W3C): browser DevTools show each metric in the request's Timing panel. */
export function formatServerTiming(metrics: ServerTimingMetric[]): string {
  return metrics
    .map(({ name, durMs, desc }) =>
      [name, desc !== undefined && `desc="${desc}"`, durMs !== undefined && `dur=${durMs.toFixed(1)}`]
        .filter(Boolean)
        .join(';'),
    )
    .join(', ');
}
