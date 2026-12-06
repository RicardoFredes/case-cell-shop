import type { Currency } from '@/modules/orders/currency.js';
import type { OrderStatus } from '@/modules/orders/order-status.js';

export type NewOrderItem = { productId: string; quantity: number; unitPriceCents: number };

/** Id, total and prices are already decided by the use case. */
export type NewOrder = {
  orderId: string;
  idempotencyKey: string;
  /** SHA-256 of the validated request body. */
  requestHash: string;
  totalCents: number;
  currency: Currency;
  items: NewOrderItem[];
  /** Of the request that placed the order; travels with the `order.placed` event. */
  correlationId: string;
};

export type PlacedOrder = {
  orderId: string;
  status: OrderStatus;
  totalCents: number;
  currency: Currency;
  createdAt: string;
};

export type StoredOrder = PlacedOrder & { requestHash: string };

/**
 * `replayed`: the key already had an order with the same body, which is returned instead of a new one.
 * Only a new order has an `eventId`: a replay writes no event.
 */
export type PlaceOrderResult =
  | { order: PlacedOrder; replayed: false; eventId: string }
  | { order: PlacedOrder; replayed: true };

export interface OrderRepository {
  findById(orderId: string): Promise<PlacedOrder | null>;

  findByIdempotencyKey(idempotencyKey: string): Promise<StoredOrder | null>;

  /**
   * Reserves stock for every item and writes the order and its `order.placed` outbox event in a single
   * transaction: all or nothing. If any
   * item lacks stock, throws `OutOfStockError` and nothing is reserved or written. If another request
   * already committed an order with the same key, returns it as a replay (same body) or throws
   * `IdempotencyKeyReusedError` (different body); this request's reservation is rolled back either way.
   */
  placeOrder(order: NewOrder): Promise<PlaceOrderResult>;
}
