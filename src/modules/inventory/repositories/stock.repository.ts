import { inArray } from 'drizzle-orm';
import type { AppDatabase } from '../../../infra/database/client.js';
import { productStock } from '../database/stock.schema.js';

/** Ids with no stock row are left out of the map. */
export interface StockReader {
  findAvailability(productIds: string[]): Promise<Map<string, number>>;
}

/** Only the owning module writes SQL against `product_stock`. */
export class DrizzleStockRepository implements StockReader {
  constructor(private readonly db: AppDatabase) {}

  /** One query for all ids (no N+1). Ids with no stock row are left out of the map. */
  async findAvailability(productIds: string[]): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const rows = await this.db
      .select({ productId: productStock.productId, available: productStock.available })
      .from(productStock)
      .where(inArray(productStock.productId, productIds));
    return new Map(rows.map((row) => [row.productId, row.available]));
  }
}
