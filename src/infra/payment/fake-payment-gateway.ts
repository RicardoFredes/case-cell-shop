import { randomUUID } from 'node:crypto';
import type {
  PaymentAuthorization,
  PaymentAuthorizationRequest,
  PaymentCallOptions,
  PaymentGateway,
} from './payment-gateway.js';

/** A payment the fake holds, with the request that created it. */
export type FakePayment = {
  paymentId: string;
  status: 'authorized' | 'captured' | 'cancelled';
  request: PaymentAuthorizationRequest;
};

/**
 * In-memory gateway injected in place of a real one. It always approves and never fails: it only shows where
 * the payment sits in the flow. Idempotent like the contract demands.
 */
export class FakePaymentGateway implements PaymentGateway {
  private readonly byOrderId = new Map<string, FakePayment>();

  async authorize(
    request: PaymentAuthorizationRequest,
    options?: PaymentCallOptions,
  ): Promise<PaymentAuthorization> {
    options?.signal?.throwIfAborted();
    const existing = this.byOrderId.get(request.orderId);
    if (existing) return { paymentId: existing.paymentId };

    const payment: FakePayment = {
      paymentId: `pay_${randomUUID()}`,
      status: 'authorized',
      request: structuredClone(request),
    };
    this.byOrderId.set(request.orderId, payment);
    return { paymentId: payment.paymentId };
  }

  async capture(paymentId: string, options?: PaymentCallOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    this.settle(paymentId, 'captured');
  }

  async cancel(paymentId: string, options?: PaymentCallOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    this.settle(paymentId, 'cancelled');
  }

  /** For tests: the payments held so far, in the order they were authorized. */
  payments(): FakePayment[] {
    return [...this.byOrderId.values()].map((payment) => structuredClone(payment));
  }

  /** Only an authorized payment changes: a repeated or late call is ignored, as a real gateway does. */
  private settle(paymentId: string, status: 'captured' | 'cancelled'): void {
    const payment = [...this.byOrderId.values()].find((held) => held.paymentId === paymentId);
    if (!payment) throw new Error(`pagamento ${paymentId} não existe no gateway`);
    if (payment.status === 'authorized') payment.status = status;
  }
}
