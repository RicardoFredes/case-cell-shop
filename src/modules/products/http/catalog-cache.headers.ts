import {
  type CacheStatusInput,
  formatCacheStatus,
  formatServerTiming,
} from '@/shared/http/helpers/cache-headers.js';
import type { CacheOutcome, ListProductsOutput } from '../use-cases/list-products.use-case.js';

const CACHE_NAME = 'case-cell-shop';

/** How each storefront outcome reads in `Cache-Status`; `detail` says which stale window served it. */
const CACHE_STATUS: Record<CacheOutcome, Pick<CacheStatusInput, 'hit' | 'fwd' | 'detail'>> = {
  hit: { hit: true },
  stale: { hit: true, detail: 'stale-while-revalidate' },
  fallback: { hit: true, detail: 'stale-if-error' },
  miss: { hit: false, fwd: 'miss' },
  revalidated: { hit: false, fwd: 'stale' },
};

/**
 * Browser-visible view of the server-side catalog cache. `Cache-Control: no-cache` keeps browsers and
 * CDNs from reusing the response without asking: it carries store availability, which changes with every sale.
 */
export function catalogCacheHeaders({ cache, timings }: Pick<ListProductsOutput, 'cache' | 'timings'>) {
  const ttlSeconds = Math.trunc(cache.freshnessRemainingMs / 1000);
  return {
    'Cache-Control': 'no-cache',
    Age: String(Math.floor(cache.ageMs / 1000)),
    'Cache-Status': formatCacheStatus({ cache: CACHE_NAME, ttlSeconds, ...CACHE_STATUS[cache.outcome] }),
    'Server-Timing': formatServerTiming([
      { name: 'cache', desc: cache.outcome },
      { name: 'erp', durMs: timings.erpMs },
      { name: 'total', durMs: timings.totalMs },
    ]),
  };
}
