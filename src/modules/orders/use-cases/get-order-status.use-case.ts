import { OrderNotFoundError } from '@/modules/orders/errors.js';
import type { OrderRepository, PlacedOrder } from '@/modules/orders/repositories/order.repository.js';

export type GetOrderStatusInput = { orderId: string };

type GetOrderStatusDeps = { orders: Pick<OrderRepository, 'findById'> };

export class GetOrderStatusUseCase {
  private readonly orders: GetOrderStatusDeps['orders'];

  constructor({ orders }: GetOrderStatusDeps) {
    this.orders = orders;
  }

  async execute({ orderId }: GetOrderStatusInput): Promise<PlacedOrder> {
    const order = await this.orders.findById(orderId);
    if (!order) throw new OrderNotFoundError();
    return order;
  }
}
