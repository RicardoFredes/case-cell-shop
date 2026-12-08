import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it, vi } from 'vitest';
import { NonRetryableMessageError } from './errors.js';
import type { MessageHandler, QueueMessage } from './queue.js';
import { routeByType } from './route-by-type.js';

const makeMessage = (overrides: Partial<QueueMessage> = {}): QueueMessage => ({
  id: '3b241101-e2bb-4255-8caf-4136c566a962',
  type: 'order.placed',
  payload: {},
  correlationId: 'corr-1',
  ...overrides,
});

const makeSut = () => {
  const placed = vi.fn<MessageHandler>().mockResolvedValue();
  const paid = vi.fn<MessageHandler>().mockResolvedValue();
  const { logger, lines } = createTestLogger();
  const sut = routeByType({ 'order.placed': placed, 'order.paid': paid }, logger);
  return { sut, placed, paid, lines };
};

describe('routeByType', () => {
  it.each(['order.unknown', 'toString'])(
    'sends a message of type %s to the DLQ without calling any handler',
    async (type) => {
      // Arrange
      const { sut, placed, paid, lines } = makeSut();

      // Act
      const run = sut(makeMessage({ type }), { attempt: 1 });

      // Assert
      await expect(run).rejects.toBeInstanceOf(NonRetryableMessageError);
      await expect(run).rejects.toMatchObject({ reason: 'unknown_message_type' });
      expect(placed).not.toHaveBeenCalled();
      expect(paid).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', event: 'queue.unknown_message_type', type }),
      );
    },
  );

  it('rethrows what the handler throws, so the queue decides the retry', async () => {
    // Arrange
    const { sut, placed } = makeSut();
    placed.mockRejectedValue(new Error('gateway fora'));

    // Act
    const run = sut(makeMessage(), { attempt: 1 });

    // Assert
    await expect(run).rejects.toThrow('gateway fora');
  });

  it('hands the message and its delivery only to the handler of its type', async () => {
    // Arrange
    const { sut, placed, paid } = makeSut();
    const message = makeMessage({ type: 'order.paid' });

    // Act
    await sut(message, { attempt: 2 });

    // Assert
    expect(paid).toHaveBeenCalledWith(message, { attempt: 2 });
    expect(placed).not.toHaveBeenCalled();
  });
});
