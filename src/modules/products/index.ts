// API pública do módulo products. O schema é público porque o checkout reserva estoque na mesma
// transação do pedido (passo 09).
export { productStock } from './database/stock.schema.js';
export { buildStockSeed, type StockSeedEntry, seedStock } from './database/stock.seed.js';
export { CatalogUnavailableError } from './errors.js';
export { DrizzleStockRepository } from './repositories/stock.repository.js';
export {
  type ListProductsInput,
  type ListProductsOutput,
  ListProductsUseCase,
  type Product,
  type StockReader,
} from './use-cases/list-products.use-case.js';
