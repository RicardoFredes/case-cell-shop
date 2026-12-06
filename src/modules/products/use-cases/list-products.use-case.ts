import type { Cache } from '../../../infra/cache/index.js';
import type { ErpProduct, ErpProductImage, ErpService } from '../../../infra/erp/index.js';
import type { Logger } from '../../../infra/telemetry/logger.js';
import { TimeoutError, withTimeout } from '../../../shared/async/with-timeout.js';
import type { StockReader } from '../../inventory/index.js';
import { CatalogUnavailableError } from '../errors.js';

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

export type ListProductsOutput = { items: Product[]; totalItems: number };

type CatalogPage = Awaited<ReturnType<ErpService['listProducts']>>;

type ListProductsDeps = {
  erp: Pick<ErpService, 'listProducts'>;
  stock: StockReader;
  logger: Logger;
  erpTimeoutMs: number;
  /** Holds ERP catalog pages only: availability changes with every sale, so it is always read fresh. */
  cache: Cache;
  cacheTtlMs: number;
  /** Millisecond clock for measuring durations (defaults to `performance.now`). */
  now?: () => number;
};

/**
 * Storefront: the ERP catalog page comes from the cache (cache-aside with TTL) or, on a miss, from the ERP
 * with a timeout; store availability is read from the database on every call. An ERP failure becomes
 * `CatalogUnavailableError` and is never cached; a cache failure only skips the cache; a database failure
 * propagates as is.
 */
export class ListProductsUseCase {
  private readonly erp: ListProductsDeps['erp'];
  private readonly stock: StockReader;
  private readonly logger: Logger;
  private readonly erpTimeoutMs: number;
  private readonly cache: Cache;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  constructor({
    erp,
    stock,
    logger,
    erpTimeoutMs,
    cache,
    cacheTtlMs,
    now = () => performance.now(),
  }: ListProductsDeps) {
    this.erp = erp;
    this.stock = stock;
    this.logger = logger;
    this.erpTimeoutMs = erpTimeoutMs;
    this.cache = cache;
    this.cacheTtlMs = cacheTtlMs;
    this.now = now;
  }

  async execute({ page, limit }: ListProductsInput): Promise<ListProductsOutput> {
    const startedAt = this.now();
    const cacheKey = `products:catalog:page=${page}:limit=${limit}`;
    let catalog = await this.readCache(cacheKey);
    const cacheStatus = catalog ? 'hit' : 'miss';
    let erpDurationMs = 0;
    if (!catalog) {
      const erpStartedAt = this.now();
      catalog = await this.fetchCatalog({ page, limit });
      erpDurationMs = this.now() - erpStartedAt;
      await this.writeCache(cacheKey, catalog);
    }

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
    this.logger.debug(
      {
        event: 'products.listed',
        page,
        limit,
        itemCount: items.length,
        cache: cacheStatus,
        durationMs: Math.round(this.now() - startedAt),
        erpDurationMs: Math.round(erpDurationMs),
      },
      'vitrine listada',
    );
    return { items, totalItems: catalog.totalItems };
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

  // The cache is an optimization: when it fails, the storefront still answers straight from the ERP.
  private async readCache(key: string): Promise<CatalogPage | undefined> {
    try {
      return await this.cache.get<CatalogPage>(key);
    } catch (err) {
      this.logCacheFailure('get', err);
      return undefined;
    }
  }

  private async writeCache(key: string, catalog: CatalogPage): Promise<void> {
    try {
      await this.cache.set(key, catalog, this.cacheTtlMs);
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

  private async fetchCatalog(page: ListProductsInput) {
    try {
      return await withTimeout((signal) => this.erp.listProducts(page, { signal }), {
        ms: this.erpTimeoutMs,
        operation: 'erp.listProducts',
      });
    } catch (err) {
      const reason = err instanceof TimeoutError ? 'timeout' : 'error';
      this.logger.warn(
        { event: 'products.catalog_unavailable', reason, err },
        'ERP indisponível para a vitrine',
      );
      throw new CatalogUnavailableError(err);
    }
  }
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
    attributes: { ...product.attributes },
    images: product.images.map((image) => ({ ...image })),
    priceCents: product.priceCents,
    compareAtPriceCents,
    currency: 'BRL',
    availableQuantity,
    inStock: availableQuantity > 0,
  };
}
