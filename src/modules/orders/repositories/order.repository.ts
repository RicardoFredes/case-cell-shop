import { and, eq, gte, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../../infra/database/client.js';
import { productStock } from '../../inventory/index.js';
import { orderItems, orders } from '../database/orders.schema.js';
import { type OrderItemRef, OutOfStockError } from '../errors.js';

export type OrderStatus = 'PENDING';
export type Currency = 'BRL';

export type NewOrderItem = { productId: string; quantity: number; unitPriceCents: number };

/** Pedido pronto para gravar: id, total e preços já decididos pelo caso de uso. */
export type NewOrder = { orderId: string; totalCents: number; currency: Currency; items: NewOrderItem[] };

export type PlacedOrder = {
  orderId: string;
  status: OrderStatus;
  totalCents: number;
  currency: Currency;
  createdAt: string;
};

export interface OrderRepository {
  /**
   * Reserva o estoque de todos os itens e grava o pedido numa transação só: tudo ou nada. Sem estoque
   * para algum item, lança `OutOfStockError` e nada é reservado nem gravado.
   */
  placeOrder(order: NewOrder): Promise<PlacedOrder>;
}

/**
 * Exceção de fronteira documentada (prompts 06 e 10): escreve em `product_stock`, do módulo inventory,
 * pelo schema público dele. Reserva e pedido precisam ser atômicos, e a transação não passa entre módulos.
 */
export class DrizzleOrderRepository implements OrderRepository {
  constructor(private readonly db: AppDatabase) {}

  async placeOrder(order: NewOrder): Promise<PlacedOrder> {
    return this.db.transaction(async (tx) => {
      // Ordem fixa por productId: dois pedidos (A, B) e (B, A) travam as linhas na mesma ordem, sem deadlock.
      const itemsInLockOrder = order.items
        .map((item, index) => ({ item, index }))
        .sort((a, b) => compareIds(a.item.productId, b.item.productId));

      const unavailable: OrderItemRef[] = [];
      for (const { item, index } of itemsInLockOrder) {
        // Condição e escrita no mesmo comando: o banco trava a linha e decide; nunca ler o saldo e depois
        // escrever (check-then-act). Sem linha afetada = sem estoque suficiente ou produto sem estoque.
        const reserved = await tx
          .update(productStock)
          .set({ available: sql`${productStock.available} - ${item.quantity}`, updatedAt: sql`now()` })
          .where(and(eq(productStock.productId, item.productId), gte(productStock.available, item.quantity)))
          .returning({ productId: productStock.productId });
        if (reserved.length === 0) unavailable.push({ index, productId: item.productId });
      }
      // Lançar dentro da transação faz rollback das reservas já feitas.
      if (unavailable.length > 0) throw new OutOfStockError(unavailable.sort((a, b) => a.index - b.index));

      const [created] = await tx
        .insert(orders)
        .values({
          id: order.orderId,
          status: 'PENDING',
          totalCents: order.totalCents,
          currency: order.currency,
        })
        .returning({ createdAt: orders.createdAt });
      await tx.insert(orderItems).values(order.items.map((item) => ({ orderId: order.orderId, ...item })));

      return {
        orderId: order.orderId,
        status: 'PENDING',
        totalCents: order.totalCents,
        currency: order.currency,
        createdAt: (created?.createdAt ?? new Date()).toISOString(),
      };
    });
  }
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
