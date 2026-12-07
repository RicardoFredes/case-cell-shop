import { describe, expect, it } from 'vitest';
import { ALERTABLE_LOG_EVENTS } from './log-events.js';

describe('ALERTABLE_LOG_EVENTS', () => {
  it('keeps the names the alert monitors query', () => {
    // Arrange
    const monitored = [
      'queue.dead_lettered',
      'queue.dead_letter_failed',
      'order.reconciliation_exhausted',
      'products.sync_stalled',
      'stock.oversold',
    ];

    // Act
    const names = Object.values(ALERTABLE_LOG_EVENTS);

    // Assert
    // Changing this list means changing the monitors too: see the alert table in docs/operacao.md.
    expect(names).toEqual(monitored);
  });
});
