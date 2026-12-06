export const ORDER_STATUSES = ['PENDING', 'INVOICED', 'RECONCILING', 'FAILED'] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * A final status never changes again. `RECONCILING` is not final: a timeout is not a failure, and the
 * outcome is still being confirmed with the ERP.
 */
const FINAL_STATUSES: ReadonlySet<OrderStatus> = new Set(['INVOICED', 'FAILED']);

export function isFinalStatus(status: OrderStatus): boolean {
  return FINAL_STATUSES.has(status);
}
