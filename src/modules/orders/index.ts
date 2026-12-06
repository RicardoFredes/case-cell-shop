// API pública do módulo orders (checkout e pedidos).
export { orderItems, orders } from './database/orders.schema.js';
export {
  type OrderItemRef,
  OutOfStockError,
  type PriceChange,
  PriceChangedError,
  PricingUnavailableError,
  ProductNotFoundError,
} from './errors.js';
export { type CheckoutRoutesDeps, registerCheckoutRoutes } from './http/checkout.routes.js';
export {
  type Currency,
  DrizzleOrderRepository,
  type NewOrder,
  type NewOrderItem,
  type OrderRepository,
  type OrderStatus,
  type PlacedOrder,
} from './repositories/order.repository.js';
export {
  type PlaceOrderInput,
  type PlaceOrderItemInput,
  PlaceOrderUseCase,
} from './use-cases/place-order.use-case.js';
