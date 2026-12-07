import { createHash, randomUUID } from 'node:crypto';
import { type Counter, context, type Meter, propagation, type Tracer } from '@opentelemetry/api';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { ProductPriceReader } from '@/modules/inventory/index.js';
import {
  IdempotencyKeyReusedError,
  type OrderItemRef,
  OutOfStockError,
  type PriceChange,
  PriceChangedError,
  PricingUnavailableError,
  ProductNotFoundError,
} from '@/modules/orders/errors.js';
import type {
  NewOrderItem,
  OrderRepository,
  PlaceOrderResult,
} from '@/modules/orders/repositories/order.repository.js';
import { noopMeter, noopTracer } from '@/shared/observability/noop.js';
import { withSpan } from '@/shared/observability/with-span.js';

export type PlaceOrderItemInput = {
  productId: string;
  quantity: number;
  /** Price the customer saw on the storefront; if it differs from the current one → `PriceChangedError`. */
  expectedUnitPriceCents: number;
};

export type PlaceOrderInput = {
  /** Client-generated per purchase intent and repeated on every retry of that purchase. */
  idempotencyKey: string;
  items: PlaceOrderItemInput[];
  /** Of the originating request; stored with the `order.placed` event to follow the order asynchronously. */
  correlationId: string;
};

type PlaceOrderDeps = {
  /** The store's mirror of the ERP prices, kept by the product sync. */
  prices: ProductPriceReader;
  orders: Pick<OrderRepository, 'findByIdempotencyKey' | 'placeOrder'>;
  logger: Logger;
  /** Time without a successful product sync after which the mirror is too old to sell on. */
  maxStaleMs: number;
  /** Defaults to `randomUUID`. The id exists before the transaction, which idempotency relies on. */
  newId?: () => string;
  meter?: Meter;
  tracer?: Tracer;
};

/** `checkout.results` outcome: a closed set, one per answer the checkout can give. */
type CheckoutOutcome =
  | 'placed'
  | 'replayed'
  | 'out_of_stock'
  | 'price_changed'
  | 'product_not_found'
  | 'pricing_unavailable'
  | 'idempotency_key_reused'
  | 'error';

/**
 * Reads the price from the store's mirror of the ERP (never the cache, never the ERP itself), compares it
 * with what the customer saw, and reserves stock while writing the `PENDING` order in a single
 * transaction. No ERP call: checkout neither depends on the ERP being up nor adds load to it. The price
 * may be as old as one sync interval; the ERP has the last word when it invoices the order.
 */
export class PlaceOrderUseCase {
  private readonly prices: ProductPriceReader;
  private readonly orders: PlaceOrderDeps['orders'];
  private readonly logger: Logger;
  private readonly maxStaleMs: number;
  private readonly newId: () => string;
  private readonly tracer: Tracer;
  private readonly results: Counter;

  constructor({
    prices,
    orders,
    logger,
    maxStaleMs,
    newId = randomUUID,
    meter = noopMeter,
    tracer = noopTracer,
  }: PlaceOrderDeps) {
    this.prices = prices;
    this.orders = orders;
    this.logger = logger;
    this.maxStaleMs = maxStaleMs;
    this.newId = newId;
    this.tracer = tracer;
    this.results = meter.createCounter('checkout.results', { description: 'Checkouts por desfecho' });
  }

  execute(input: PlaceOrderInput): Promise<PlaceOrderResult> {
    return withSpan(this.tracer, 'checkout.place_order', async (span) => {
      let outcome: CheckoutOutcome = 'error';
      try {
        const result = await this.place(input);
        outcome = result.replayed ? 'replayed' : 'placed';
        span.setAttribute('order.id', result.order.orderId);
        return result;
      } catch (err) {
        outcome = checkoutOutcomeOf(err);
        throw err;
      } finally {
        span.setAttribute('outcome', outcome);
        this.results.add(1, { outcome });
      }
    });
  }

  private async place({ idempotencyKey, items, correlationId }: PlaceOrderInput): Promise<PlaceOrderResult> {
    const requestHash = hashRequest(items);

    // Fast path for sequential retries: no price read and no transaction. Concurrent retries can all miss
    // here; the unique key inside `placeOrder` settles those.
    const existing = await this.orders.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) throw this.keyReused(existing.orderId);
      const { requestHash: _, ...order } = existing;
      this.logReplay(order.orderId);
      return { order, replayed: true };
    }

    const priced = this.priceItems(items, await this.readPrices(items.map((item) => item.productId)));

    const totalCents = priced.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
    const orderId = this.newId();

    let result: PlaceOrderResult;
    try {
      result = await this.orders.placeOrder({
        orderId,
        idempotencyKey,
        requestHash,
        totalCents,
        currency: 'BRL',
        items: priced,
        correlationId,
        traceContext: activeTraceContext(),
      });
    } catch (err) {
      if (err instanceof IdempotencyKeyReusedError) {
        this.logger.warn(
          { event: 'checkout.idempotency_key_reused' },
          'Idempotency-Key reutilizada com outro pedido',
        );
      }
      if (err instanceof OutOfStockError) {
        this.logger.warn(
          { event: 'checkout.out_of_stock', productIds: err.unavailable.map((item) => item.productId) },
          'checkout recusado por falta de estoque',
        );
      }
      throw err;
    }

    if (result.replayed) {
      this.logReplay(result.order.orderId);
      return result;
    }
    this.logger.info(
      { event: 'checkout.placed', orderId, eventId: result.eventId, itemCount: priced.length, totalCents },
      'pedido criado com estoque reservado',
    );
    return result;
  }

  private keyReused(orderId: string): IdempotencyKeyReusedError {
    this.logger.warn(
      { event: 'checkout.idempotency_key_reused', orderId },
      'Idempotency-Key reutilizada com outro pedido',
    );
    return new IdempotencyKeyReusedError();
  }

  private logReplay(orderId: string): void {
    this.logger.info({ event: 'checkout.replayed', orderId }, 'checkout repetido devolve o pedido já criado');
  }

  /** One read for all items, outside the reservation transaction. */
  private async readPrices(productIds: string[]): Promise<Map<string, number>> {
    const { stale, prices } = await this.prices.findPrices(productIds, this.maxStaleMs);
    if (stale) {
      this.logger.warn(
        { event: 'checkout.pricing_unavailable', reason: 'mirror_stale' },
        'sem sync com o ERP além da tolerância; checkout recusado',
      );
      throw new PricingUnavailableError();
    }
    return prices;
  }

  /** A missing product or a price different from what the customer saw stops checkout before the reservation. */
  private priceItems(items: PlaceOrderItemInput[], prices: Map<string, number>): NewOrderItem[] {
    const missing: OrderItemRef[] = [];
    const changes: PriceChange[] = [];
    const priced: NewOrderItem[] = [];

    items.forEach((item, index) => {
      const unitPriceCents = prices.get(item.productId);
      if (unitPriceCents === undefined) {
        missing.push({ index, productId: item.productId });
        return;
      }
      if (unitPriceCents !== item.expectedUnitPriceCents) {
        changes.push({
          index,
          productId: item.productId,
          expectedUnitPriceCents: item.expectedUnitPriceCents,
          currentUnitPriceCents: unitPriceCents,
        });
      }
      priced.push({ productId: item.productId, quantity: item.quantity, unitPriceCents });
    });

    if (missing.length > 0) {
      this.logger.info(
        { event: 'checkout.product_not_found', productIds: missing.map((item) => item.productId) },
        'checkout com produto que a loja não tem no espelho do ERP',
      );
      throw new ProductNotFoundError(missing);
    }
    if (changes.length > 0) {
      this.logger.info(
        { event: 'checkout.price_changed', productIds: changes.map((change) => change.productId) },
        'preço mudou desde que o cliente viu',
      );
      throw new PriceChangedError(changes);
    }
    return priced;
  }
}

/** The active trace as W3C headers, or `undefined` when there is none to continue. */
function activeTraceContext(): Record<string, string> | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return Object.keys(carrier).length > 0 ? carrier : undefined;
}

function checkoutOutcomeOf(err: unknown): CheckoutOutcome {
  if (err instanceof OutOfStockError) return 'out_of_stock';
  if (err instanceof PriceChangedError) return 'price_changed';
  if (err instanceof ProductNotFoundError) return 'product_not_found';
  if (err instanceof PricingUnavailableError) return 'pricing_unavailable';
  if (err instanceof IdempotencyKeyReusedError) return 'idempotency_key_reused';
  return 'error';
}

/**
 * Hash of the validated items in a fixed field order, so JSON whitespace or key order in the request never
 * turns a retry into a "different" order.
 */
function hashRequest(items: PlaceOrderItemInput[]): string {
  const canonical = items.map((item) => [item.productId, item.quantity, item.expectedUnitPriceCents]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
