import { AppError } from '../../shared/errors/index.js';

/** Seconds suggested to the client before retrying (`Retry-After` header). */
const PRICING_RETRY_AFTER_SECONDS = 5;

/** Identified by its position in the request body, so errors can point to `items.N.*`. */
export type OrderItemRef = { index: number; productId: string };

/** The price the customer saw (`expected`) differs from the current ERP price. */
export type PriceChange = OrderItemRef & { expectedUnitPriceCents: number; currentUnitPriceCents: number };

const formatBrl = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Nothing in the order was reserved (all or nothing). */
export class OutOfStockError extends AppError {
  readonly unavailable: OrderItemRef[];

  constructor(unavailable: OrderItemRef[]) {
    super('Estoque insuficiente para um ou mais itens do pedido. Nada foi reservado.', {
      code: 'OUT_OF_STOCK',
      status: 409,
      title: 'Out Of Stock',
      errors: unavailable.map(({ index }) => ({
        field: `items.${index}.quantity`,
        message: 'Estoque insuficiente para a quantidade pedida.',
      })),
    });
    this.unavailable = unavailable;
  }
}

export class ProductNotFoundError extends AppError {
  readonly missing: OrderItemRef[];

  constructor(missing: OrderItemRef[]) {
    super('Um ou mais produtos do pedido não existem.', {
      code: 'PRODUCT_NOT_FOUND',
      status: 422,
      title: 'Product Not Found',
      errors: missing.map(({ index }) => ({
        field: `items.${index}.productId`,
        message: 'Produto não encontrado.',
      })),
    });
    this.missing = missing;
  }
}

/**
 * Nothing was reserved: the customer confirms the new price with another checkout. Guarantees nobody
 * unknowingly pays an amount different from the one shown.
 */
export class PriceChangedError extends AppError {
  readonly changes: PriceChange[];

  constructor(changes: PriceChange[]) {
    super('O preço de um ou mais itens mudou. Confirme os novos preços para continuar.', {
      code: 'PRICE_CHANGED',
      status: 409,
      title: 'Price Changed',
      errors: changes.map((change) => ({
        field: `items.${change.index}.expectedUnitPriceCents`,
        message: `Preço mudou de ${formatBrl(change.expectedUnitPriceCents)} para ${formatBrl(change.currentUnitPriceCents)}.`,
      })),
    });
    this.changes = changes;
  }
}

/** The ERP (source of price) failed or timed out; checkout never charges a price it has not confirmed. */
export class PricingUnavailableError extends AppError {
  constructor(cause: unknown) {
    super('Não foi possível confirmar os preços agora. Tente novamente em instantes.', {
      code: 'PRICING_UNAVAILABLE',
      status: 503,
      title: 'Pricing Unavailable',
      retryAfterSeconds: PRICING_RETRY_AFTER_SECONDS,
      cause,
    });
  }
}
