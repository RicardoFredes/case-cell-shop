import type { Counter, Meter } from '@opentelemetry/api';
import type { PaymentGateway } from '@/infra/payment/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { OrderRepository, PaymentToSettle } from '@/modules/orders/repositories/order.repository.js';
import { withTimeout } from '@/shared/async/with-timeout.js';
import { noopMeter } from '@/shared/observability/noop.js';

type SettlePaymentsDeps = {
  orders: Pick<OrderRepository, 'findPaymentsToSettle' | 'markPaymentCaptured' | 'markPaymentCancelled'>;
  payments: Pick<PaymentGateway, 'capture' | 'cancel'>;
  /** Deadline for each gateway call; past it the payment stays `AUTHORIZED` for the next cycle. */
  paymentTimeoutMs: number;
  /** Payments settled per cycle. */
  batchSize: number;
  logger: Logger;
  meter?: Meter;
};

export type SettlePaymentsResult = { captured: number; cancelled: number; failed: number };

/**
 * Finishes the authorized payments of orders that reached a final status: captures the payment of an
 * `INVOICED` order and cancels the one of a `FAILED` order. It reads the order status instead of reacting
 * to an event because an order ends by more than one path (invoicing, reconciliation, manual resolution).
 *
 * No claim and no lease: capture and cancel are idempotent at the gateway, so two replicas settling the
 * same payment, or a cycle repeating one whose result was not recorded, change nothing.
 */
export class SettlePaymentsUseCase {
  private readonly orders: SettlePaymentsDeps['orders'];
  private readonly payments: SettlePaymentsDeps['payments'];
  private readonly paymentTimeoutMs: number;
  private readonly batchSize: number;
  private readonly logger: Logger;
  private readonly outcomes: Counter;

  constructor({
    orders,
    payments,
    paymentTimeoutMs,
    batchSize,
    logger,
    meter = noopMeter,
  }: SettlePaymentsDeps) {
    this.orders = orders;
    this.payments = payments;
    this.paymentTimeoutMs = paymentTimeoutMs;
    this.batchSize = batchSize;
    this.logger = logger;
    this.outcomes = meter.createCounter('orders.payment.settlements', {
      description: 'Desfechos da captura e do cancelamento de pagamentos',
    });
  }

  async runOnce(): Promise<SettlePaymentsResult> {
    const result: SettlePaymentsResult = { captured: 0, cancelled: 0, failed: 0 };
    const pending = await this.orders.findPaymentsToSettle(this.batchSize);
    for (const payment of pending) {
      try {
        await this.settle(payment);
        result[payment.action === 'capture' ? 'captured' : 'cancelled'] += 1;
      } catch (err) {
        // One payment failing must not hold the others: it stays `AUTHORIZED` and the next cycle repeats it.
        result.failed += 1;
        this.outcomes.add(1, { outcome: 'failed' });
        this.logger.warn(
          { event: 'payment.settlement_failed', orderId: payment.orderId, action: payment.action, err },
          'captura ou cancelamento do pagamento falhou; o próximo ciclo repete',
        );
      }
    }
    return result;
  }

  private async settle({ orderId, paymentId, action }: PaymentToSettle): Promise<void> {
    if (action === 'capture') {
      await withTimeout((signal) => this.payments.capture(paymentId, { signal }), {
        ms: this.paymentTimeoutMs,
        operation: 'payment.capture',
      });
      await this.orders.markPaymentCaptured(orderId);
      this.outcomes.add(1, { outcome: 'captured' });
      this.logger.info({ event: 'payment.captured', orderId, paymentId }, 'pagamento capturado no gateway');
      return;
    }
    await withTimeout((signal) => this.payments.cancel(paymentId, { signal }), {
      ms: this.paymentTimeoutMs,
      operation: 'payment.cancel',
    });
    await this.orders.markPaymentCancelled(orderId);
    this.outcomes.add(1, { outcome: 'cancelled' });
    this.logger.info(
      { event: 'payment.cancelled', orderId, paymentId },
      'autorização do pagamento cancelada',
    );
  }
}
