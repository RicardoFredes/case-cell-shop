import type { ErpProduct } from '@/infra/erp/index.js';

export interface StockReader {
  /** Units that can be sold per product, never negative. Ids with no stock row are left out. */
  findAvailability(productIds: string[]): Promise<Map<string, number>>;
}

export type AppliedErpProducts = {
  /** Rows whose stock or price changed. */
  applied: number;
  /** Products left with less stock on hand than the store has already reserved. */
  oversold: string[];
};

/** The write side of the mirror, used only by the sync. */
export interface ProductMirror {
  /**
   * Writes stock and price of each product whose ERP `updatedAt` is not older than the one stored, creating
   * the row when there is none. Never touches the reservations. Applying the same products twice changes
   * nothing.
   */
  applyErpProducts(products: ErpProduct[]): Promise<AppliedErpProducts>;

  /** The newest ERP `updatedAt` in the mirror (ISO 8601), where the next cycle resumes; `null` when empty. */
  latestErpUpdatedAt(): Promise<string | null>;

  /** Records that a sync cycle just ended without an ERP failure. */
  markSynced(): Promise<void>;

  /** Time since the last cycle that ended without an ERP failure, on the database clock; `null` if none did. */
  syncAgeMs(): Promise<number | null>;
}

export type MirroredPrices = {
  /** No cycle ended without an ERP failure within `maxStaleMs`: the prices are too old to sell on. */
  stale: boolean;
  /** Unit price in cents per product; products with no row or no price are left out. */
  prices: Map<string, number>;
};

export interface ProductPriceReader {
  findPrices(productIds: string[], maxStaleMs: number): Promise<MirroredPrices>;
}
