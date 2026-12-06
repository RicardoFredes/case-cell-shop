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

type ListProductsDeps = {
  erp: Pick<ErpService, 'listProducts'>;
  stock: StockReader;
  logger: Logger;
  erpTimeoutMs: number;
  /** Millisecond clock for measuring durations (defaults to `performance.now`). */
  now?: () => number;
};

/**
 * Uncached storefront: every call reads catalog and price from the ERP (with a timeout) and fills in the
 * store availability. An ERP failure becomes `CatalogUnavailableError`; a database failure propagates as is.
 */
export class ListProductsUseCase {
  private readonly erp: ListProductsDeps['erp'];
  private readonly stock: StockReader;
  private readonly logger: Logger;
  private readonly erpTimeoutMs: number;
  private readonly now: () => number;

  constructor({ erp, stock, logger, erpTimeoutMs, now = () => performance.now() }: ListProductsDeps) {
    this.erp = erp;
    this.stock = stock;
    this.logger = logger;
    this.erpTimeoutMs = erpTimeoutMs;
    this.now = now;
  }

  async execute({ page, limit }: ListProductsInput): Promise<ListProductsOutput> {
    const startedAt = this.now();
    const catalog = await this.fetchCatalog({ page, limit });
    const erpDurationMs = this.now() - startedAt;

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
