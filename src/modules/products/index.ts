// Stock belongs to the inventory module and is read through the StockReader interface.
export { CatalogUnavailableError } from './errors.js';
export { ProductSchema } from './http/product.schema.js';
export { type ProductRoutesDeps, registerProductRoutes } from './http/products.routes.js';
export {
  type ListProductsInput,
  type ListProductsOutput,
  ListProductsUseCase,
  type Product,
} from './use-cases/list-products.use-case.js';
