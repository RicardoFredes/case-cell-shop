import type { SettlePaymentsUseCase } from '@/modules/orders/index.js';
import type { WorkerDefinition } from './background-worker.js';

type PaymentSettlementWorkerDeps = {
  settlePayments: Pick<SettlePaymentsUseCase, 'runOnce'>;
  intervalMs: number;
};

/** Captures or cancels, every interval, the authorized payments of orders that reached a final status. */
export function paymentSettlementWorker({
  settlePayments,
  intervalMs,
}: PaymentSettlementWorkerDeps): WorkerDefinition {
  return {
    name: 'payment-settlement',
    trigger: { type: 'interval', intervalMs, run: () => settlePayments.runOnce() },
  };
}
