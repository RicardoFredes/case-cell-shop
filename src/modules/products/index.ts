// API pública do módulo products (vitrine). O estoque é do módulo inventory, lido pela porta StockReader.
export { CatalogUnavailableError } from './errors.js';
export {
  type ListProductsInput,
  type ListProductsOutput,
  ListProductsUseCase,
  type Product,
  type StockReader,
} from './use-cases/list-products.use-case.js';
