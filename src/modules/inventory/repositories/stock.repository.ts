import { inArray } from 'drizzle-orm';
import type { AppDatabase } from '../../../infra/database/client.js';
import { productStock } from '../database/stock.schema.js';

/** Leitura da disponibilidade no banco da loja. Só o módulo dono escreve SQL em `product_stock`. */
export class DrizzleStockRepository {
  constructor(private readonly db: AppDatabase) {}

  /** Uma consulta para todos os ids (sem N+1). Ids sem linha de estoque ficam fora do mapa. */
  async findAvailability(productIds: string[]): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const rows = await this.db
      .select({ productId: productStock.productId, available: productStock.available })
      .from(productStock)
      .where(inArray(productStock.productId, productIds));
    return new Map(rows.map((row) => [row.productId, row.available]));
  }
}
