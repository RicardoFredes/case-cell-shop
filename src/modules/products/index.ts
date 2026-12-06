// API pública do módulo products (vitrine). O estoque é do módulo inventory, lido pela interface StockReader.
export { CatalogUnavailableError } from './errors.js';
export { ProductSchema } from './http/product.schema.js';
export { type ProductRoutesDeps, registerProductRoutes } from './http/products.routes.js';
export {
  type ListProductsInput,
  type ListProductsOutput,
  ListProductsUseCase,
  type Product,
} from './use-cases/list-products.use-case.js';
