import { type ErpFaults, HEALTHY_ERP_FAULTS } from './unstable-erp.service.js';

const scenario = (faults: Partial<ErpFaults>): ErpFaults => ({ ...HEALTHY_ERP_FAULTS, ...faults });

/** Ready-made fault configurations for manual testing, applied by the devtools route. */
export const ERP_FAULT_SCENARIOS = {
  healthy: scenario({}),
  slow: scenario({ latencyMs: 800, latencyJitterMs: 400 }),
  down: scenario({ failureRate: 1 }),
  'no-response': scenario({ hangRate: 1 }),
  flaky: scenario({ latencyMs: 200, failureRate: 0.2, hangRate: 0.1 }),
  'slow-invoicing': scenario({ latencyMs: 5_000, operations: ['createInvoice'] }),
  'invoice-down': scenario({ failureRate: 1, operations: ['createInvoice'] }),
  'invoice-lost-response': scenario({ lostResponseRate: 1, operations: ['createInvoice'] }),
  'lookup-down': scenario({ failureRate: 1, operations: ['findInvoiceByOrderId'] }),
  'sync-down': scenario({ failureRate: 1, operations: ['listProductsUpdatedSince'] }),
  'manual-invoicing': scenario({ holdRate: 1, operations: ['createInvoice'] }),
} as const satisfies Record<string, ErpFaults>;

export type ErpFaultScenario = keyof typeof ERP_FAULT_SCENARIOS;

export function isErpFaultScenario(name: string): name is ErpFaultScenario {
  return Object.hasOwn(ERP_FAULT_SCENARIOS, name);
}
