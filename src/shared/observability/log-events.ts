/**
 * Log events that alert monitors are built on (e.g. a Datadog Log Monitor on `@event:<name>`). Renaming one
 * silently breaks its alert: change it only together with the alert table in docs/operacao.md, and say so in the
 * commit (`BREAKING CHANGE`).
 */
export const ALERTABLE_LOG_EVENTS = {
  /** A queue message gave up and went to the DLQ. */
  deadLettered: 'queue.dead_lettered',
  /** Not even the DLQ could keep the message: it survives only in this log line. */
  deadLetterFailed: 'queue.dead_letter_failed',
  /** An order ran out of reconciliation attempts with no answer from the ERP and needs an operator. */
  reconciliationExhausted: 'order.reconciliation_exhausted',
  /** No product sync succeeded within the outage tolerance: checkout is refusing every order. */
  syncStalled: 'products.sync_stalled',
  /** The ERP lowered a product's stock below what the store already reserved: accepted orders will fail. */
  stockOversold: 'stock.oversold',
} as const;
