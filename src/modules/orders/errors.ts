import { AppError } from '../../shared/errors/index.js';

/** Segundos sugeridos ao cliente antes de tentar de novo (header `Retry-After`). */
const PRICING_RETRY_AFTER_SECONDS = 5;

/** Item do pedido identificado pela posição no corpo da requisição (para apontar `items.N.*`). */
export type OrderItemRef = { index: number; productId: string };

/** Preço que o cliente viu diferente do preço atual no ERP. */
export type PriceChange = OrderItemRef & { expectedUnitPriceCents: number; currentUnitPriceCents: number };

const formatBrl = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Algum item não tem estoque suficiente. Nada do pedido foi reservado (tudo ou nada). */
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

/** Algum `productId` não existe no ERP. */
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
 * O preço atual no ERP difere do que o cliente viu. Nada foi reservado: o cliente confirma o novo preço
 * com outro checkout. Garante que ninguém pague um valor diferente do mostrado sem saber.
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

/** O ERP (fonte do preço) falhou ou não respondeu no prazo; o checkout não cobra preço que não confirmou. */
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
