import { randomUUID } from 'node:crypto';
import type { ErpProduct, ErpService } from '../../../infra/erp/index.js';
import type { Logger } from '../../../infra/telemetry/logger.js';
import { TimeoutError, withTimeout } from '../../../shared/async/with-timeout.js';
import {
  type OrderItemRef,
  OutOfStockError,
  type PriceChange,
  PriceChangedError,
  PricingUnavailableError,
  ProductNotFoundError,
} from '../errors.js';
import type { NewOrderItem, OrderRepository, PlacedOrder } from '../repositories/order.repository.js';

export type PlaceOrderItemInput = {
  productId: string;
  quantity: number;
  /** Price the customer saw on the storefront; if it differs from the current one → `PriceChangedError`. */
  expectedUnitPriceCents: number;
};

export type PlaceOrderInput = { items: PlaceOrderItemInput[] };

type PlaceOrderDeps = {
  erp: Pick<ErpService, 'getProductsByIds'>;
  orders: OrderRepository;
  logger: Logger;
  erpTimeoutMs: number;
  /** Defaults to `randomUUID`. The id exists before the transaction, which idempotency relies on. */
  newId?: () => string;
};

/**
 * Confirms the price at the source (ERP, never the cache), compares it with what the customer saw, and
 * reserves stock while writing the `PENDING` order in a single transaction. The ERP is called outside the
 * transaction and with a timeout.
 */
export class PlaceOrderUseCase {
  private readonly erp: PlaceOrderDeps['erp'];
  private readonly orders: OrderRepository;
  private readonly logger: Logger;
  private readonly erpTimeoutMs: number;
  private readonly newId: () => string;

  constructor({ erp, orders, logger, erpTimeoutMs, newId = randomUUID }: PlaceOrderDeps) {
    this.erp = erp;
    this.orders = orders;
    this.logger = logger;
    this.erpTimeoutMs = erpTimeoutMs;
    this.newId = newId;
  }

  async execute({ items }: PlaceOrderInput): Promise<PlacedOrder> {
    const products = await this.fetchCurrentPrices(items.map((item) => item.productId));
    const priced = this.priceItems(items, new Map(products.map((product) => [product.id, product])));

    const totalCents = priced.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
    const orderId = this.newId();

    let placed: PlacedOrder;
    try {
      placed = await this.orders.placeOrder({ orderId, totalCents, currency: 'BRL', items: priced });
    } catch (err) {
      if (err instanceof OutOfStockError) {
        this.logger.warn(
          { event: 'checkout.out_of_stock', productIds: err.unavailable.map((item) => item.productId) },
          'checkout recusado por falta de estoque',
        );
      }
      throw err;
    }

    this.logger.info(
      { event: 'checkout.placed', orderId, itemCount: priced.length, totalCents },
      'pedido criado com estoque reservado',
    );
    return placed;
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
