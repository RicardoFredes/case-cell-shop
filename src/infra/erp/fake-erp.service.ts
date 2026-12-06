import { randomUUID } from 'node:crypto';
import { CATALOG_SEED } from './catalog.seed.js';
import type { ErpCallOptions, ErpInvoice, ErpInvoiceRequest, ErpProduct, ErpService } from './erp.service.js';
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

  async getProductsByIds(ids: string[], options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    return ids.flatMap((id) => {
      const product = this.products.get(id);
      return product ? [structuredClone(product)] : [];
    });
  }

  /**
   * Like the legacy ERP, validates only the data and issues a new invoice on every valid call, even for an
   * `orderId` already invoiced. The answer goes through the same translator a real ERP client would use.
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
    return null;
  }

  /**
   * Fake-only (outside the `ErpService` contract): simulates a change made in the ERP, such as a new price,
   * for integration tests. Returns the updated product.
   */
  updateProduct(id: string, changes: ErpProductChanges): ErpProduct {
    const current = this.products.get(id);
    if (!current) throw new Error(`Produto ${id} não existe no ERP fake`);
    const updated = structuredClone({ ...current, ...changes, id, updatedAt: this.now().toISOString() });
    this.products.set(id, updated);
    return structuredClone(updated);
  }
}
