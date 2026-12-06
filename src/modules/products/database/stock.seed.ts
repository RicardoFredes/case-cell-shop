import type { Database } from '../../../infra/database/client.js';
import { productStock } from './stock.schema.js';

export type StockSeedEntry = { productId: string; available: number };

/**
 * Insere o estoque inicial sem sobrescrever o que já existe: rodar de novo não duplica linhas nem repõe
 * estoque vendido. Devolve quantas linhas entraram.
 */
export async function seedStock(database: Pick<Database, 'db'>, entries: StockSeedEntry[]): Promise<number> {
  if (entries.length === 0) return 0;
  const inserted = await database.db
    .insert(productStock)
    .values(entries)
    .onConflictDoNothing({ target: productStock.productId })
    .returning({ productId: productStock.productId });
  return inserted.length;
}

/**
 * Estoque de demonstração derivado do catálogo, determinístico para a demo ter todos os casos: a maioria
 * com 50, alguns esgotados (0), alguns com estoque baixo (1 a 3) e o último produto sem linha de estoque.
 */
export function buildStockSeed(products: readonly { id: string }[]): StockSeedEntry[] {
  return products.slice(0, -1).map((product, index) => {
    if (index % 10 === 3) return { productId: product.id, available: 0 };
    if (index % 10 === 7) return { productId: product.id, available: 1 + (index % 3) };
    return { productId: product.id, available: 50 };
  });
}
