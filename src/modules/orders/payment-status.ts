export const PAYMENT_STATUSES = ['AUTHORIZED', 'CAPTURED', 'CANCELLED'] as const;

/**
 * Where the payment of an order stands, apart from the order status. `AUTHORIZED` holds the amount without
 * charging it; it ends `CAPTURED` once the order is invoiced, or `CANCELLED` if the order failed.
 */
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
