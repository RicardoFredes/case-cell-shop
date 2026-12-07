import { and, eq, inArray, isNotNull, max, sql } from 'drizzle-orm';
import type { AppDatabase } from '@/infra/database/client.js';
import type { ErpProduct } from '@/infra/erp/index.js';
import {
  PRODUCT_SYNC_STATE_ID,
  productStock,
  productSyncState,
  sellableStock,
} from '@/modules/inventory/database/stock.schema.js';
import type {
  AppliedErpProducts,
  MirroredPrices,
  ProductMirror,
  ProductPriceReader,
  StockReader,
} from './stock.repository.js';

/** Only the owning module writes SQL against `product_stock`, except the reservation (see `orders`). */
export class DrizzleStockRepository implements StockReader, ProductMirror, ProductPriceReader {
  constructor(private readonly db: AppDatabase) {}

  /** One query for all ids (no N+1). */
  async findAvailability(productIds: string[]): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const rows = await this.db
      .select({ productId: productStock.productId, available: sql<number>`greatest(${sellableStock}, 0)` })
      .from(productStock)
      .where(inArray(productStock.productId, productIds));
    return new Map(rows.map((row) => [row.productId, row.available]));
  }

  async applyErpProducts(products: ErpProduct[]): Promise<AppliedErpProducts> {
    if (products.length === 0) return { applied: 0, oversold: [] };
    const ids = products.map((product) => product.id);
    return this.db.transaction(async (tx) => {
      const before = await tx
        .select({
          productId: productStock.productId,
          onHand: productStock.onHand,
          unitPriceCents: productStock.unitPriceCents,
        })
        .from(productStock)
        .where(inArray(productStock.productId, ids));
      const previous = new Map(before.map((row) => [row.productId, row]));

      // Not older, rather than newer: a local decrease made after the mirror already held the ERP's
      // post-invoice value would otherwise never be corrected, because the ERP timestamp did not move.
      const written = await tx
        .insert(productStock)
        .values(
          products.map((product) => ({
            productId: product.id,
            onHand: product.stockOnHand,
            unitPriceCents: product.priceCents,
            erpUpdatedAt: new Date(product.updatedAt),
          })),
        )
        .onConflictDoUpdate({
          target: productStock.productId,
          set: {
            onHand: sql`excluded.on_hand`,
            unitPriceCents: sql`excluded.unit_price_cents`,
            erpUpdatedAt: sql`excluded.erp_updated_at`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`${productStock.erpUpdatedAt} is null or excluded.erp_updated_at >= ${productStock.erpUpdatedAt}`,
        })
        .returning({
          productId: productStock.productId,
          onHand: productStock.onHand,
          reserved: productStock.reserved,
          unitPriceCents: productStock.unitPriceCents,
        });

      const changed = written.filter((row) => {
        const old = previous.get(row.productId);
        return !old || old.onHand !== row.onHand || old.unitPriceCents !== row.unitPriceCents;
      });
      return {
        applied: changed.length,
        oversold: changed.filter((row) => row.onHand < row.reserved).map((row) => row.productId),
      };
    });
  }

  async latestErpUpdatedAt(): Promise<string | null> {
    const [row] = await this.db.select({ latest: max(productStock.erpUpdatedAt) }).from(productStock);
    return row?.latest?.toISOString() ?? null;
  }

  async markSynced(): Promise<void> {
    await this.db
      .insert(productSyncState)
      .values({ id: PRODUCT_SYNC_STATE_ID, lastSuccessAt: sql`now()` })
      .onConflictDoUpdate({ target: productSyncState.id, set: { lastSuccessAt: sql`now()` } });
  }

  async syncAgeMs(): Promise<number | null> {
    const [row] = await this.db
      .select({
        ageMs: sql<number>`(extract(epoch from now() - ${productSyncState.lastSuccessAt}) * 1000)::float8`,
      })
      .from(productSyncState)
      .where(eq(productSyncState.id, PRODUCT_SYNC_STATE_ID));
    return row ? Number(row.ageMs) : null;
  }

  async findPrices(productIds: string[], maxStaleMs: number): Promise<MirroredPrices> {
    const ageMs = await this.syncAgeMs();
    const stale = ageMs === null || ageMs > maxStaleMs;
    if (productIds.length === 0) return { stale, prices: new Map() };
    const rows = await this.db
      .select({ productId: productStock.productId, unitPriceCents: productStock.unitPriceCents })
      .from(productStock)
      .where(and(inArray(productStock.productId, productIds), isNotNull(productStock.unitPriceCents)));
    return {
      stale,
      prices: new Map(
        rows.flatMap((row) => (row.unitPriceCents === null ? [] : [[row.productId, row.unitPriceCents]])),
      ),
    };
  }
}
