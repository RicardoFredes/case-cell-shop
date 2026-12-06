import { z } from 'zod';

export const ORDER_PLACED = 'order.placed';

/**
 * Contract of the `order.placed` event, shared by the producer (checkout) and the consumer (invoicing).
 * It carries everything invoicing needs, so the consumer never reads the store database to build the
 * invoice. A format change bumps `version`: events already in the outbox, queue or DLQ keep the old one.
 */
export const OrderPlacedEventSchema = z.object({
  eventId: z.uuid(),
  type: z.literal(ORDER_PLACED),
  version: z.literal(1),
  occurredAt: z.iso.datetime(),
  orderId: z.uuid(),
  totalCents: z.number().int().nonnegative(),
  currency: z.literal('BRL'),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.number().int().positive(),
        unitPriceCents: z.number().int().nonnegative(),
      }),
    )
    .min(1),
});

export type OrderPlacedEvent = z.infer<typeof OrderPlacedEventSchema>;
