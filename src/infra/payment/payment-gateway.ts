export type PaymentAuthorizationRequest = {
  /** Store order id, sent as the idempotency key: one authorization per order, whatever the retries. */
  orderId: string;
  /** Amount to hold, in integer cents. */
  totalCents: number;
  currency: 'BRL';
};

export type PaymentAuthorization = { paymentId: string };

export type PaymentCallOptions = {
  /** Cancels the call (e.g. the caller's timeout). */
  signal?: AbortSignal;
};

/**
 * Payment gateway of the store. Every operation is idempotent, unlike the ERP: repeating a call after a
 * timeout is safe and settles the unknown outcome. Any error, timeout included, leaves the outcome unknown;
 * there is no "declined" answer in this contract.
 *
 * Use cases depend only on this type; the composition root decides which implementation to inject
 * (currently `FakePaymentGateway`).
 */
export interface PaymentGateway {
  /** Holds the amount without charging it. The same `orderId` always gets the same `paymentId`. */
  authorize(
    request: PaymentAuthorizationRequest,
    options?: PaymentCallOptions,
  ): Promise<PaymentAuthorization>;

  /** Charges an authorized payment. Capturing it again does nothing. */
  capture(paymentId: string, options?: PaymentCallOptions): Promise<void>;

  /** Releases an authorized payment without charging it. Cancelling it again does nothing. */
  cancel(paymentId: string, options?: PaymentCallOptions): Promise<void>;
}
