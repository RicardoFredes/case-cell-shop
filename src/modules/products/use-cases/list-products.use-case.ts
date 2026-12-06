import type { ErpProduct, ErpService } from '../../../infra/erp/index.js';
import type { Logger } from '../../../infra/telemetry/logger.js';
import { TimeoutError, withTimeout } from '../../../shared/async/with-timeout.js';
import { CatalogUnavailableError } from '../errors.js';

export type ListProductsInput = { page: number; limit: number };

/** Produto da vitrine: catálogo e preço do ERP, disponibilidade do banco da loja. */
export type Product = {
  id: string;
  name: string;
  category: string;
  attributes: Record<string, string>;
  priceCents: number;
  currency: 'BRL';
  availableQuantity: number;
  inStock: boolean;
};

export type ListProductsOutput = { items: Product[]; totalItems: number };

/** Porta de leitura do estoque da loja. Ids sem linha de estoque ficam fora do mapa. */
export type StockReader = {
  findAvailability(productIds: string[]): Promise<Map<string, number>>;
};

type ListProductsDeps = {
  erp: Pick<ErpService, 'listProducts'>;
  stock: StockReader;
  logger: Logger;
  erpTimeoutMs: number;
  /** Relógio em milissegundos para medir durações (padrão `performance.now`). */
  now?: () => number;
};

/**
 * Vitrine sem cache: a cada chamada lê catálogo e preço do ERP (com timeout) e completa com a
 * disponibilidade da loja. Falha do ERP vira `CatalogUnavailableError`; falha do banco sobe como está.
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
      // Produto do ERP sem estoque cadastrado: aparece esgotado. Não se vende o que não se sabe se existe.
      this.logger.warn(
        { event: 'products.stock_missing', productIds: missing },
        'produtos do ERP sem linha de estoque na loja',
      );
    }

    const items = catalog.items.map((product) => toProduct(product, availability.get(product.id) ?? 0));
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

function toProduct(product: ErpProduct, availableQuantity: number): Product {
  return {
    id: product.id,
    name: product.name,
    category: product.category,
    attributes: { ...product.attributes },
    priceCents: product.priceCents,
    currency: 'BRL',
    availableQuantity,
    inStock: availableQuantity > 0,
  };
}
