import { describe, expect, it } from 'vitest';
import { type OrderPlacedEvent, OrderPlacedEventSchema } from './order-placed.event.js';

const makeEvent = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  eventId: '3b241101-e2bb-4255-8caf-4136c566a962',
  type: 'order.placed',
  version: 1,
  occurredAt: '2026-12-06T12:00:00.000Z',
  orderId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  totalCents: 11980,
  currency: 'BRL',
  items: [{ productId: 'case-iphone-15-silicone', quantity: 2, unitPriceCents: 5990 }],
  ...overrides,
});

describe('OrderPlacedEventSchema', () => {
  it.each([
    ['an unknown version', { version: 2 }],
    ['an order without items', { items: [] }],
    ['another event type', { type: 'order.invoiced' }],
  ])('rejects %s', (_, overrides) => {
    // Act
    const result = OrderPlacedEventSchema.safeParse(makeEvent(overrides));

    // Assert
    expect(result.success).toBe(false);
  });

  it('accepts a version 1 order.placed event', () => {
    // Arrange
    const event = makeEvent();

    // Act
    const parsed: OrderPlacedEvent = OrderPlacedEventSchema.parse(event);

    // Assert
    expect(parsed).toEqual(event);
  });
});
