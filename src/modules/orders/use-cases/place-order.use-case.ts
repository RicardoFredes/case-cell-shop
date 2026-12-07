import { createHash, randomUUID } from 'node:crypto';
import { type Counter, context, type Meter, propagation, type Tracer } from '@opentelemetry/api';
import type { ErpProduct, ErpService } from '@/infra/erp/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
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
import { TimeoutError, withTimeout } from '@/shared/async/with-timeout.js';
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
  erp: Pick<ErpService, 'getProductsByIds'>;
  orders: Pick<OrderRepository, 'findByIdempotencyKey' | 'placeOrder'>;
  logger: Logger;
  erpTimeoutMs: number;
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
 * Confirms the price at the source (ERP, never the cache), compares it with what the customer saw, and
 * reserves stock while writing the `PENDING` order in a single transaction. The ERP is called outside the
 * transaction and with a timeout.
 */
export class PlaceOrderUseCase {
  private readonly erp: PlaceOrderDeps['erp'];
  private readonly orders: PlaceOrderDeps['orders'];
  private readonly logger: Logger;
  private readonly erpTimeoutMs: number;
  private readonly newId: () => string;
  private readonly tracer: Tracer;
  private readonly results: Counter;

  constructor({
    erp,
    orders,
    logger,
    erpTimeoutMs,
    newId = randomUUID,
    meter = noopMeter,
    tracer = noopTracer,
  }: PlaceOrderDeps) {
    this.erp = erp;
    this.orders = orders;
    this.logger = logger;
    this.erpTimeoutMs = erpTimeoutMs;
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

    // Fast path for sequential retries: no ERP call and no transaction. Concurrent retries can all miss
    // here; the unique key inside `placeOrder` settles those.
    const existing = await this.orders.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) throw this.keyReused(existing.orderId);
      const { requestHash: _, ...order } = existing;
      this.logReplay(order.orderId);
      return { order, replayed: true };
    }

    const products = await this.fetchCurrentPrices(items.map((item) => item.productId));
    const priced = this.priceItems(items, new Map(products.map((product) => [product.id, product])));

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

  /** One ERP call for all items, outside the transaction and with a deadline. */
  private async fetchCurrentPrices(productIds: string[]): Promise<ErpProduct[]> {
    try {
      return await withTimeout((signal) => this.erp.getProductsByIds(productIds, { signal }), {
        ms: this.erpTimeoutMs,
        operation: 'erp.getProductsByIds',
      });
    } catch (err) {
      const reason = err instanceof TimeoutError ? 'timeout' : 'error';
      this.logger.warn(
        { event: 'checkout.pricing_unavailable', reason, err },
        'ERP indisponível para confirmar preços',
      );
      throw new PricingUnavailableError(err);
    }
  }

  /** A missing product or a price different from what the customer saw stops checkout before touching the database. */
  private priceItems(items: PlaceOrderItemInput[], products: Map<string, ErpProduct>): NewOrderItem[] {
    const missing: OrderItemRef[] = [];
    const changes: PriceChange[] = [];
    const priced: NewOrderItem[] = [];

    items.forEach((item, index) => {
      const product = products.get(item.productId);
      if (!product) {
        missing.push({ index, productId: item.productId });
        return;
      }
      if (product.priceCents !== item.expectedUnitPriceCents) {
        changes.push({
          index,
          productId: item.productId,
          expectedUnitPriceCents: item.expectedUnitPriceCents,
          currentUnitPriceCents: product.priceCents,
        });
      }
      priced.push({ productId: item.productId, quantity: item.quantity, unitPriceCents: product.priceCents });
    });

    if (missing.length > 0) {
      this.logger.info(
        { event: 'checkout.product_not_found', productIds: missing.map((item) => item.productId) },
        'checkout com produto inexistente no ERP',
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
