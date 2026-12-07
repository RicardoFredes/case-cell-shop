import { randomUUID } from 'node:crypto';
import { CATALOG_SEED } from './catalog.seed.js';
import type {
  ErpCallOptions,
  ErpInvoice,
  ErpInvoiceRequest,
  ErpProduct,
  ErpService,
  ErpUpdatedSinceQuery,
} from './erp.service.js';
import { type ErpInvoiceResponse, translateInvoiceResponse } from './erp-invoice.translator.js';

/** What a test may change on a product; `id` is fixed and `updatedAt` is computed. */
export type ErpProductChanges = Partial<Omit<ErpProduct, 'id' | 'updatedAt'>>;

/** An invoice the fake issued, with the request that produced it. */
export type IssuedInvoice = { invoiceId: string; request: ErpInvoiceRequest };

type FakeErpOptions = {
  /** Clock used for the `updatedAt` set by `updateProduct`. */
  now?: () => Date;
};

/**
 * In-memory ERP injected in place of the real one. Answers instantly and never fails technically; it only
 * rejects an invoice whose data is invalid. Latency, timeouts and failures come from `UnstableErpService`.
 */
export class FakeErpService implements ErpService {
  // Map keeps insertion order, so listing stays stable after updateProduct. Products go in and out as
  // clones, like a remote ERP: no caller can mutate the fake's state through a returned object.
  private readonly products: Map<string, ErpProduct>;
  private readonly now: () => Date;
  private readonly invoices: IssuedInvoice[] = [];

  constructor(
    products: readonly ErpProduct[] = CATALOG_SEED,
    { now = () => new Date() }: FakeErpOptions = {},
  ) {
    this.products = new Map(products.map((product) => [product.id, structuredClone(product)]));
    this.now = now;
  }

  async listProducts({ page, limit }: { page: number; limit: number }, options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    const start = (page - 1) * limit;
    return {
      items: [...this.products.values()]
        .slice(start, start + limit)
        .map((product) => structuredClone(product)),
      totalItems: this.products.size,
    };
  }

  async listProductsUpdatedSince({ since, afterId, limit }: ErpUpdatedSinceQuery, options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    const sinceMs = since === null ? null : Date.parse(since);
    return [...this.products.values()]
      .filter((product) => {
        if (sinceMs === null) return true;
        const updatedMs = Date.parse(product.updatedAt);
        if (updatedMs !== sinceMs) return updatedMs > sinceMs;
        return afterId === undefined || product.id > afterId;
      })
      .sort(
        (a, b) =>
          Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .slice(0, limit)
      .map((product) => structuredClone(product));
  }

  async getProductsByIds(ids: string[], options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    return ids.flatMap((id) => {
      const product = this.products.get(id);
      return product ? [structuredClone(product)] : [];
    });
  }

  /**
   * Like the legacy ERP, validates only the data and issues a new invoice on every valid call, even for an
   * `orderId` already invoiced. An issued invoice lowers the stock of its items; an invoice the stock
   * cannot cover is rejected whole. The answer goes through the same translator a real ERP client would use.
   */
  async createInvoice(request: ErpInvoiceRequest, options?: ErpCallOptions): Promise<ErpInvoice> {
    options?.signal?.throwIfAborted();
    return translateInvoiceResponse(this.issue(structuredClone(request)));
  }

  async findInvoiceByOrderId(orderId: string, options?: ErpCallOptions): Promise<ErpInvoice | null> {
    options?.signal?.throwIfAborted();
    const issued = this.invoices.find((invoice) => invoice.request.orderId === orderId);
    return issued ? { invoiceId: issued.invoiceId } : null;
  }

  /** Fake-only (outside the `ErpService` contract): invoices issued so far, so tests can count ERP calls. */
  issuedInvoices(): IssuedInvoice[] {
    return structuredClone(this.invoices);
  }

  private issue(request: ErpInvoiceRequest): ErpInvoiceResponse {
    const problem = this.validateInvoice(request);
    if (problem) return { status: 'rejected', message: problem };
    const updatedAt = this.now().toISOString();
    for (const [productId, quantity] of quantityByProduct(request)) {
      const product = this.products.get(productId) as ErpProduct;
      this.products.set(productId, { ...product, stockOnHand: product.stockOnHand - quantity, updatedAt });
    }
    const invoiceId = randomUUID();
    this.invoices.push({ invoiceId, request });
    return { status: 'issued', invoiceId };
  }

  private validateInvoice({ items, totalCents }: ErpInvoiceRequest): string | null {
    if (items.length === 0) return 'pedido sem itens';
    const unknown = items.find((item) => !this.products.has(item.productId));
    if (unknown) return `produto ${unknown.productId} não cadastrado`;
    const sum = items.reduce((acc, item) => acc + item.quantity * item.unitPriceCents, 0);
    if (sum !== totalCents) return `total ${totalCents} difere da soma dos itens ${sum}`;
    for (const [productId, quantity] of quantityByProduct({ items })) {
      const onHand = this.products.get(productId)?.stockOnHand ?? 0;
      if (onHand < quantity) return `saldo insuficiente para o produto ${productId}`;
    }
    return null;
  }

  /**
   * Fake-only (outside the `ErpService` contract): simulates a change made in the ERP, such as a new price
   * or a stock adjustment. Returns the updated product.
   */
  updateProduct(id: string, changes: ErpProductChanges): ErpProduct {
    const current = this.products.get(id);
    if (!current) throw new Error(`Produto ${id} não existe no ERP fake`);
    const updated = structuredClone({ ...current, ...changes, id, updatedAt: this.now().toISOString() });
    this.products.set(id, updated);
    return structuredClone(updated);
  }
}

/** One entry per product: an order may list the same product in more than one item. */
function quantityByProduct({ items }: Pick<ErpInvoiceRequest, 'items'>): Map<string, number> {
  const quantities = new Map<string, number>();
  for (const item of items) {
    quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
  }
  return quantities;
}
