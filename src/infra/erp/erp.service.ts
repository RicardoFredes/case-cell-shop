/** Hosted outside the store; the ERP only stores the URL. */
export type ErpProductImage = {
  /** Absolute https URL. */
  url: string;
  /** Alt text (accessibility), in Portuguese. */
  alt: string;
};

/** Shape delivered by the legacy ERP, the source of truth for catalog and price. */
export type ErpProduct = {
  /** Stable technical key: the store stock mirrors it. */
  id: string;
  /** ERP commercial code, e.g. 'CCS-IP15-SIL'. */
  sku: string;
  name: string;
  description: string;
  brand: string;
  /** Product type, e.g. 'phone-case', 'screen-protector', 'charger'. */
  category: string;
  /**
   * Category-specific, e.g. { deviceModel: 'iPhone 15', material: 'Silicone' }. Selling another kind of
   * product changes only the data, not the contract.
   */
  attributes: Record<string, string>;
  /** Ordered: the first one is the main image. May be empty. */
  images: ErpProductImage[];
  /** Sale price in integer cents (no floating point for money): the only price checkout charges. */
  priceCents: number;
  /** Original ("was") price in cents; `null` when there is no sale. */
  compareAtPriceCents: number | null;
  /** Units physically in stock, a non-negative integer. The ERP lowers it when it issues an invoice. */
  stockOnHand: number;
  /** ISO 8601. Moves on any change to the product, stock included. */
  updatedAt: string;
};

/**
 * Cursor over products ordered by (`updatedAt`, `id`). `since: null` starts from the beginning. `afterId`
 * skips the products already read that share the `since` timestamp, so a page boundary in the middle of
 * one timestamp neither repeats nor loses a product.
 */
export type ErpUpdatedSinceQuery = {
  /** ISO 8601. */
  since: string | null;
  afterId?: string;
  limit: number;
};

export type ErpInvoiceRequest = {
  /** Store order id, sent as the external reference. */
  orderId: string;
  items: { productId: string; quantity: number; unitPriceCents: number }[];
  totalCents: number;
  currency: 'BRL';
};

/** Already translated: the rest of the API never sees the ERP's raw response. */
export type ErpInvoice = { invoiceId: string };

export type ErpCallOptions = {
  /** Cancels the call (e.g. the caller's timeout). */
  signal?: AbortSignal;
};

/**
 * Use cases depend only on this type; the composition root decides which implementation to inject
 * (currently `FakeErpService`).
 */
export interface ErpService {
  listProducts(
    page: { page: number; limit: number },
    options?: ErpCallOptions,
  ): Promise<{ items: ErpProduct[]; totalItems: number }>;

  /** Products changed at or after `since`, oldest change first, at most `limit`. */
  listProductsUpdatedSince(query: ErpUpdatedSinceQuery, options?: ErpCallOptions): Promise<ErpProduct[]>;

  /** Returns only the products found, in the requested order; the caller decides what to do with the missing ones. */
  getProductsByIds(ids: string[], options?: ErpCallOptions): Promise<ErpProduct[]>;

  /**
   * Issues an invoice and lowers the stock of its items. The ERP does not deduplicate: every call that succeeds issues a new invoice, even
   * for the same `orderId`. Throws `ErpInvoiceRejectedError` when the ERP rejects the order (final answer);
   * any other error, timeout included, leaves the outcome unknown.
   */
  createInvoice(request: ErpInvoiceRequest, options?: ErpCallOptions): Promise<ErpInvoice>;

  /**
   * Reads the invoice issued for `orderId` (the external reference `createInvoice` sends), or `null` when
   * there is none. The ERP may hold several for one order; this returns the first issued. Only a successful
   * answer is a confirmation: an error or timeout says nothing about whether the invoice exists.
   */
  findInvoiceByOrderId(orderId: string, options?: ErpCallOptions): Promise<ErpInvoice | null>;
}
