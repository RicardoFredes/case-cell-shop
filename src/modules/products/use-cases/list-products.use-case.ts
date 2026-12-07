import type { Counter, Meter, Tracer } from '@opentelemetry/api';
import {
  CACHE_REFRESH_BACKOFF,
  type Cache,
  type CacheStrategy,
  cacheEntryTtlMs,
} from '@/infra/cache/index.js';
import type { ErpProduct, ErpProductImage, ErpService } from '@/infra/erp/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { StockReader } from '@/modules/inventory/index.js';
import { CatalogUnavailableError } from '@/modules/products/errors.js';
import { backoffDelayMs } from '@/shared/async/backoff.js';
import { TimeoutError, withTimeout } from '@/shared/async/with-timeout.js';
import { noopMeter, noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';

export type ListProductsInput = { page: number; limit: number };

/** Catalog and price come from the ERP; availability comes from the store database. */
export type Product = {
  id: string;
  sku: string;
  name: string;
  description: string;
  brand: string;
  category: string;
  attributes: Record<string, string>;
  /** In ERP order: the first one is the main image. Empty when the product has no photo. */
  images: ErpProductImage[];
  priceCents: number;
  /** Original ("was") price: only when greater than `priceCents` (a real sale); otherwise `null`. */
  compareAtPriceCents: number | null;
  currency: 'BRL';
  availableQuantity: number;
  inStock: boolean;
};

export type ListProductsOutput = {
  items: Product[];
  totalItems: number;
  cache: {
    outcome: CacheOutcome;
    /** The catalog was served past its fresh time. */
    stale: boolean;
    /** Age of the catalog served (0 when it came from the ERP in this call). */
    ageMs: number;
    /** Fresh time left for the catalog served; negative once stale. */
    freshnessRemainingMs: number;
  };
  timings: { totalMs: number; erpMs: number };
};

type CatalogPage = Awaited<ReturnType<ErpService['listProducts']>>;
type CatalogEntry = { page: CatalogPage; cachedAt: number };
export type CacheOutcome = 'hit' | 'stale' | 'miss' | 'revalidated' | 'fallback';
/** `catalog.cache.lookups` outcome: how the catalog was served, or that it could not be. */
type LookupOutcome = CacheOutcome | 'unavailable';
type RefreshFailures = { count: number; retryAt: number };

/** Keys under backoff come from client input (`page`), so this state is bounded. */
const MAX_TRACKED_FAILURES = 1_000;

type ListProductsDeps = {
  erp: Pick<ErpService, 'listProducts'>;
  stock: StockReader;
  logger: Logger;
  erpTimeoutMs: number;
  /** Holds ERP catalog pages only: availability changes with every sale, so it is always read fresh. */
  cache: Cache;
  cacheStrategy: CacheStrategy;
  refreshBackoff?: { baseMs: number; maxMs: number };
  /** Millisecond clock for measuring durations (defaults to `performance.now`). */
  now?: () => number;
  /** Wall clock (epoch ms) for entry age: with a shared cache, every instance must agree on it. */
  currentTimeMs?: () => number;
  random?: () => number;
  meter?: Meter;
  tracer?: Tracer;
};

/**
 * Storefront. The ERP catalog page comes from the cache with stale-while-revalidate and stale-if-error;
 * store availability is read from the database on every call. Concurrent ERP fetches for the same page
 * are shared (single-flight), and failed fetches back off with jitter before the next attempt. No call
 * ever retries or waits inside the request.
 */
export class ListProductsUseCase {
  private readonly erp: ListProductsDeps['erp'];
  private readonly stock: StockReader;
  private readonly logger: Logger;
  private readonly erpTimeoutMs: number;
  private readonly cache: Cache;
  private readonly strategy: CacheStrategy;
  private readonly refreshBackoff: { baseMs: number; maxMs: number };
  private readonly now: () => number;
  private readonly currentTimeMs: () => number;
  private readonly random: () => number;
  private readonly tracer: Tracer;
  private readonly lookups: Counter;
  private readonly inFlight = new Map<string, Promise<CatalogPage>>();
  private readonly failures = new Map<string, RefreshFailures>();

  constructor({
    erp,
    stock,
    logger,
    erpTimeoutMs,
    cache,
    cacheStrategy,
    refreshBackoff = CACHE_REFRESH_BACKOFF,
    now = () => performance.now(),
    currentTimeMs = () => Date.now(),
    random = Math.random,
    meter = noopMeter,
    tracer = noopTracer,
  }: ListProductsDeps) {
    this.erp = erp;
    this.stock = stock;
    this.logger = logger;
    this.erpTimeoutMs = erpTimeoutMs;
    this.cache = cache;
    this.strategy = cacheStrategy;
    this.refreshBackoff = refreshBackoff;
    this.now = now;
    this.currentTimeMs = currentTimeMs;
    this.random = random;
    this.tracer = tracer;
    this.lookups = meter.createCounter('catalog.cache.lookups', {
      description: 'Leituras do catálogo da vitrine, por desfecho do cache',
    });
  }

  execute(input: ListProductsInput): Promise<ListProductsOutput> {
    return withSpan(this.tracer, 'products.list', async (span) => {
      const result = await this.list(input);
      span.setAttribute('cache.outcome', result.cache.outcome);
      return result;
    });
  }

  private async list({ page, limit }: ListProductsInput): Promise<ListProductsOutput> {
    const startedAt = this.now();
    const input = { page, limit };
    const key = `products:catalog:page=${page}:limit=${limit}`;
    const { catalog, outcome, ageMs, erpDurationMs } = await this.resolveCatalogCounted(key, input);

    const ids = catalog.items.map((product) => product.id);
    const availability = ids.length > 0 ? await this.stock.findAvailability(ids) : new Map<string, number>();

    const missing = ids.filter((id) => !availability.has(id));
    if (missing.length > 0) {
      // ERP product with no stock row: shown as sold out. We do not sell what we cannot confirm exists.
      this.logger.warn(
        { event: 'products.stock_missing', productIds: missing },
        'produtos do ERP sem linha de estoque na loja',
      );
    }

    const items = catalog.items.map((product) =>
      toProduct(product, availability.get(product.id) ?? 0, this.validCompareAtPrice(product)),
    );
    const totalMs = this.now() - startedAt;
    this.logger.debug(
      {
        event: 'products.listed',
        page,
        limit,
        itemCount: items.length,
        cache: outcome,
        cacheAgeMs: Math.round(ageMs),
        durationMs: Math.round(totalMs),
        erpDurationMs: Math.round(erpDurationMs),
      },
      'vitrine listada',
    );
    return {
      items,
      totalItems: catalog.totalItems,
      cache: {
        outcome,
        stale: outcome === 'stale' || outcome === 'fallback',
        ageMs,
        freshnessRemainingMs: this.strategy.freshMs - ageMs,
      },
      timings: { totalMs, erpMs: erpDurationMs },
    };
  }

  private async resolveCatalogCounted(key: string, input: ListProductsInput) {
    let outcome: LookupOutcome = 'unavailable';
    try {
      const resolved = await this.resolveCatalog(key, input);
      outcome = resolved.outcome;
      return resolved;
    } finally {
      this.lookups.add(1, { outcome });
    }
  }

  private async resolveCatalog(key: string, input: ListProductsInput) {
    const entry = await this.readCache(key);
    const nowMs = this.currentTimeMs();
    const ageMs = entry ? Math.max(0, nowMs - entry.cachedAt) : Number.POSITIVE_INFINITY;
    const { freshMs, staleWhileRevalidateMs, staleIfErrorMs } = this.strategy;

    if (entry && ageMs < freshMs) {
      return { catalog: entry.page, outcome: 'hit' as CacheOutcome, ageMs, erpDurationMs: 0 };
    }
    if (entry && ageMs < freshMs + staleWhileRevalidateMs) {
      this.refreshInBackground(key, input, nowMs);
      return { catalog: entry.page, outcome: 'stale' as CacheOutcome, ageMs, erpDurationMs: 0 };
    }
    const fallback = entry && ageMs < freshMs + staleIfErrorMs ? entry : undefined;

    const backoff = this.failures.get(key);
    if (backoff && nowMs < backoff.retryAt) {
      // Still backing off from a failed fetch: do not hit the ERP again yet.
      if (fallback) {
        this.logCatalogUnavailable('backoff', undefined, true);
        return { catalog: fallback.page, outcome: 'fallback' as CacheOutcome, ageMs, erpDurationMs: 0 };
      }
      const err = new Error('ERP em backoff depois de falha recente');
      this.logCatalogUnavailable('backoff', err, false);
      throw new CatalogUnavailableError(err);
    }

    const erpStartedAt = this.now();
    try {
      const catalog = await this.fetchShared(key, input);
      const outcome: CacheOutcome = fallback ? 'revalidated' : 'miss';
      return { catalog, outcome, ageMs: 0, erpDurationMs: this.now() - erpStartedAt };
    } catch (err) {
      this.logCatalogUnavailable(failureReason(err), err, Boolean(fallback));
      if (!fallback) throw new CatalogUnavailableError(err);
      return { catalog: fallback.page, outcome: 'fallback' as CacheOutcome, ageMs, erpDurationMs: 0 };
    }
  }

  private refreshInBackground(key: string, input: ListProductsInput, nowMs: number) {
    const backoff = this.failures.get(key);
    if (this.inFlight.has(key) || (backoff && nowMs < backoff.retryAt)) return;
    this.fetchShared(key, input).then(
      () =>
        this.logger.debug({ event: 'products.cache_refreshed', key }, 'catálogo atualizado em background'),
      (err: unknown) =>
        this.logger.warn(
          {
            event: 'products.cache_refresh_failed',
            key,
            reason: failureReason(err),
            attempt: this.failures.get(key)?.count,
            err,
          },
          'refresh do catálogo falhou; seguindo com o dado stale',
        ),
    );
  }

  /** Single-flight: concurrent callers for the same key share one ERP fetch (and its cache write). */
  private fetchShared(key: string, input: ListProductsInput): Promise<CatalogPage> {
    const running = this.inFlight.get(key);
    if (running) return running;
    const fetching = this.fetchAndStore(key, input).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, fetching);
    return fetching;
  }

  private async fetchAndStore(key: string, input: ListProductsInput): Promise<CatalogPage> {
    try {
      const page = await withTimeout((signal) => this.erp.listProducts(input, { signal }), {
        ms: this.erpTimeoutMs,
        operation: 'erp.listProducts',
      });
      this.failures.delete(key);
      await this.writeCache(key, { page, cachedAt: this.currentTimeMs() });
      return page;
    } catch (err) {
      this.recordFailure(key);
      throw err;
    }
  }

  private recordFailure(key: string) {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    const delayMs = backoffDelayMs(count, { ...this.refreshBackoff, random: this.random });
    this.failures.delete(key);
    if (this.failures.size >= MAX_TRACKED_FAILURES) {
      // Map keeps insertion order: drop the oldest key under backoff.
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(key, { count, retryAt: this.currentTimeMs() + delayMs });
  }

  // The cache is an optimization: when it fails, the storefront still answers straight from the ERP.
  private async readCache(key: string): Promise<CatalogEntry | undefined> {
    try {
      return await this.cache.get<CatalogEntry>(key);
    } catch (err) {
      this.logCacheFailure('get', err);
      return undefined;
    }
  }

  private async writeCache(key: string, entry: CatalogEntry): Promise<void> {
    try {
      await this.cache.set(key, entry, cacheEntryTtlMs(this.strategy));
    } catch (err) {
      this.logCacheFailure('set', err);
    }
  }

  private logCacheFailure(operation: 'get' | 'set', err: unknown) {
    this.logger.warn(
      { event: 'products.cache_unavailable', operation, err },
      'cache da vitrine indisponível; seguindo direto para o ERP',
    );
  }

  private logCatalogUnavailable(reason: string, err: unknown, fallback: boolean) {
    this.logger.warn(
      { event: 'products.catalog_unavailable', reason, fallback, err },
      fallback ? 'ERP indisponível; vitrine servida com o catálogo stale' : 'ERP indisponível para a vitrine',
    );
  }

  /**
   * A "was" price not greater than the sale price is inconsistent ERP data: showing "was R$ 59,90, now
   * R$ 69,90" would mislead the customer. The storefront omits the "was" price and logs a warning.
   */
  private validCompareAtPrice(product: ErpProduct): number | null {
    const { compareAtPriceCents, priceCents } = product;
    if (compareAtPriceCents === null || compareAtPriceCents > priceCents) return compareAtPriceCents;
    this.logger.warn(
      { event: 'products.invalid_compare_at_price', productId: product.id, priceCents, compareAtPriceCents },
      'preço "de" do ERP não é maior que o preço de venda; omitido na vitrine',
    );
    return null;
  }
}

function failureReason(err: unknown): 'timeout' | 'error' {
  return err instanceof TimeoutError ? 'timeout' : 'error';
}

function toProduct(
  product: ErpProduct,
  availableQuantity: number,
  compareAtPriceCents: number | null,
): Product {
  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    description: product.description,
    brand: product.brand,
    category: product.category,
    attributes: structuredClone(product.attributes),
    images: structuredClone(product.images),
    priceCents: product.priceCents,
    compareAtPriceCents,
    currency: 'BRL',
    availableQuantity,
    inStock: availableQuantity > 0,
  };
}
