import { createTestDatabase } from '@test/helpers/database.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { DrizzleDeadLetterStore } from '@/infra/database/dead-letter.store.js';
import { deadLetterMessages } from '@/infra/database/schema.js';
import type { DeadLetter } from '@/infra/queue/index.js';

const makeDeadLetter = (overrides: Partial<DeadLetter> = {}): DeadLetter => ({
  message: {
    id: '3b241101-e2bb-4255-8caf-4136c566a962',
    type: 'order.placed',
    payload: { orderId: 'x', version: 9 },
    correlationId: 'corr-1',
  },
  attempts: 1,
  reason: 'non_retryable',
  lastError: 'evento inválido',
  ...overrides,
});

describe('DrizzleDeadLetterStore', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  const makeSut = () => ({ sut: new DrizzleDeadLetterStore(database.db) });

  it('caps the stored error text at 1000 characters', async () => {
    // Arrange
    const { sut } = makeSut();

    // Act
    await sut.save(makeDeadLetter({ lastError: 'x'.repeat(5_000) }));

    // Assert
    const [row] = await database.db.select().from(deadLetterMessages);
    expect(row?.lastError).toHaveLength(1_000);
  });

  it('keeps every occurrence of the same message', async () => {
    // Arrange
    const { sut } = makeSut();

    // Act
    await sut.save(makeDeadLetter());
    await sut.save(makeDeadLetter({ reason: 'max_attempts', attempts: 5 }));

    // Assert
    expect(await database.db.select().from(deadLetterMessages)).toHaveLength(2);
  });

  it('stores the message with payload, correlation id, attempts, reason and error', async () => {
    // Arrange
    const { sut } = makeSut();

    // Act
    await sut.save(makeDeadLetter());

    // Assert
    const [row] = await database.db.select().from(deadLetterMessages);
    expect(row).toEqual({
      id: expect.any(String),
      messageId: '3b241101-e2bb-4255-8caf-4136c566a962',
      type: 'order.placed',
      payload: { orderId: 'x', version: 9 },
      correlationId: 'corr-1',
      attempts: 1,
      reason: 'non_retryable',
      lastError: 'evento inválido',
      deadLetteredAt: expect.any(Date),
      resolvedAt: null,
      resolution: null,
    });
  });
});
