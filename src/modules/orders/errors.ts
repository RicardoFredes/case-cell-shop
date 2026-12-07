import { AppError, ConflictError, NotFoundError } from '@/shared/errors/index.js';
import { formatBrl } from '@/shared/format/currency.js';

/** Seconds suggested to the client before retrying (`Retry-After` header). */
const PRICING_RETRY_AFTER_SECONDS = 5;

/** Identified by its position in the request body, so errors can point to `items.N.*`. */
export type OrderItemRef = { index: number; productId: string };

/** The price the customer saw (`expected`) differs from the current ERP price. */
export type PriceChange = OrderItemRef & { expectedUnitPriceCents: number; currentUnitPriceCents: number };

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

/**
 * The store's copy of the ERP prices is too old to sell on (no product sync succeeded within the outage
 * tolerance); checkout never charges a price it cannot stand behind.
 */
export class PricingUnavailableError extends AppError {
  constructor(cause?: unknown) {
    super('Não foi possível confirmar os preços agora. Tente novamente em instantes.', {
      code: 'PRICING_UNAVAILABLE',
      status: 503,
      title: 'Pricing Unavailable',
      retryAfterSeconds: PRICING_RETRY_AFTER_SECONDS,
      cause,
    });
  }
}

/**
 * The same `Idempotency-Key` arrived with a different order. Replaying the first order would hide the
 * mistake, and running the new one would break the key's promise; the client must use a new key.
 */
export class IdempotencyKeyReusedError extends AppError {
  constructor() {
    super('Esta Idempotency-Key já foi usada com outro pedido. Gere uma chave nova para um pedido novo.', {
      code: 'IDEMPOTENCY_KEY_REUSED',
      status: 422,
      title: 'Idempotency Key Reused',
    });
  }
}

export class IdempotencyKeyMissingError extends AppError {
  constructor() {
    super(
      'O header Idempotency-Key é obrigatório: gere um UUID por compra e repita-o nas novas tentativas.',
      {
        code: 'IDEMPOTENCY_KEY_MISSING',
        status: 400,
        title: 'Idempotency Key Missing',
      },
    );
  }
}

export class IdempotencyKeyInvalidError extends AppError {
  constructor() {
    super('O header Idempotency-Key deve ter de 1 a 255 caracteres.', {
      code: 'IDEMPOTENCY_KEY_INVALID',
      status: 400,
      title: 'Idempotency Key Invalid',
    });
  }
}

export class OrderNotFoundError extends NotFoundError {
  constructor() {
    super('Pedido não encontrado.', { code: 'ORDER_NOT_FOUND', title: 'Order Not Found' });
  }
}

/** Status transitions only start from `PENDING`; the order already reached another status. */
export class OrderNotPendingError extends ConflictError {
  constructor() {
    super('O pedido não está mais PENDING; o status não pode ser alterado.', {
      code: 'ORDER_NOT_PENDING',
      title: 'Order Not Pending',
    });
  }
}

/** Operator actions only change an order whose invoice outcome is unknown; this one already has a final one. */
export class OrderNotUncertainError extends ConflictError {
  constructor() {
    super('O pedido não está sem desfecho (RECONCILING ou faturamento em andamento); nada foi alterado.', {
      code: 'ORDER_NOT_UNCERTAIN',
      title: 'Order Not Uncertain',
    });
  }
}
