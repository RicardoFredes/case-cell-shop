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
  /** ISO 8601. */
  updatedAt: string;
};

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

  /** Returns only the products found, in the requested order; the caller decides what to do with the missing ones. */
  getProductsByIds(ids: string[], options?: ErpCallOptions): Promise<ErpProduct[]>;
}
