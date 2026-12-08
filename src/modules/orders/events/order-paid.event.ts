import { z } from 'zod';
import { OrderPlacedEventSchema } from './order-placed.event.js';

export const ORDER_PAID = 'order.paid';

/**
 * Contract of the `order.paid` event, written in the same transaction that records the payment
 * authorization and consumed by invoicing. It repeats what `order.placed` carries, so invoicing still never
 * reads the store database to build the invoice. A format change bumps `version`.
 */
export const OrderPaidEventSchema = OrderPlacedEventSchema.extend({
  type: z.literal(ORDER_PAID),
  paymentId: z.string().min(1),
});

export type OrderPaidEvent = z.infer<typeof OrderPaidEventSchema>;
