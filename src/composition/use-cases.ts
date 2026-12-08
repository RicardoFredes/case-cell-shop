import type { Meter, Tracer } from '@opentelemetry/api';
import { registerDatabaseGauges } from '@/composition/gauges.js';
import type { Infra } from '@/composition/infra.js';
import type { Config } from '@/config.js';
import { CACHE_STRATEGIES, type Cache, type CacheStrategy } from '@/infra/cache/index.js';
import type { AppDatabase } from '@/infra/database/client.js';
import type { ErpService } from '@/infra/erp/index.js';
import type { PaymentGateway } from '@/infra/payment/index.js';
import type { Queue } from '@/infra/queue/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { DrizzleStockRepository, SyncProductsUseCase } from '@/modules/inventory/index.js';
import {
  DiscardDeadLetterUseCase,
  DrizzleDeadLetterAdminRepository,
  ListDeadLettersUseCase,
  ReprocessDeadLettersUseCase,
  ReprocessDeadLetterUseCase,
} from '@/modules/operations/index.js';
import {
  AuthorizePaymentUseCase,
  DrizzleOrderRepository,
  ForceOrderStatusUseCase,
  GetOrderStatusUseCase,
  HandleOrderPaidUseCase,
  ListStuckOrdersUseCase,
  PlaceOrderUseCase,
  ReconcileOrdersUseCase,
  ResolveOrderUseCase,
  RestartReconciliationUseCase,
  SettlePaymentsUseCase,
} from '@/modules/orders/index.js';
import { ListProductsUseCase } from '@/modules/products/index.js';

type UseCasesSources = {
  config: Pick<
    Config,
    | 'ERP_CATALOG_TIMEOUT_MS'
    | 'ERP_INVOICE_TIMEOUT_MS'
    | 'ERP_LOOKUP_TIMEOUT_MS'
    | 'RECONCILIATION_BATCH_SIZE'
    | 'RECONCILIATION_SETTLE_MS'
    | 'RECONCILIATION_MAX_ATTEMPTS'
    | 'RECONCILIATION_RETRY_BASE_MS'
    | 'RECONCILIATION_RETRY_MAX_MS'
    | 'OPS_PUBLISH_TIMEOUT_MS'
    | 'PRODUCT_SYNC_BATCH_SIZE'
    | 'PRODUCT_SYNC_MAX_PAGES'
    | 'PRODUCT_SYNC_OVERLAP_MS'
    | 'ERP_SYNC_TIMEOUT_MS'
    | 'ERP_OUTAGE_TOLERANCE_MS'
    | 'PAYMENT_TIMEOUT_MS'
    | 'PAYMENT_SETTLEMENT_BATCH_SIZE'
  >;
  infra: Pick<Infra, 'database' | 'erp' | 'payments' | 'catalogCache' | 'telemetry' | 'queue'>;
  logger: Logger;
};

export type UseCasesDeps = {
  logger: Logger;
  /** Types from `@opentelemetry/api` only: the SDK and exporters stay in the composition root. */
  meter: Meter;
  tracer: Tracer;
  db: AppDatabase;
  /** Owner of catalog, price and stock; every module that talks to the ERP shares this instance. */
  erp: ErpService;
  /** Where the store authorizes, captures and cancels payments. */
  payments: PaymentGateway;
  /** Deadline of each gateway call. The default lives only in `config.ts`. */
  paymentTimeoutMs: number;
  /** Payments captured or cancelled per settlement cycle. */
  paymentSettlementBatchSize: number;
  /** Storefront deadline for reading the ERP catalog. The default lives only in `config.ts`. */
  erpCatalogTimeoutMs: number;
  /** Worker deadline for the ERP to issue the invoice. The default lives only in `config.ts`. */
  erpInvoiceTimeoutMs: number;
  /** Reconciliation deadline for the ERP to say whether an order has an invoice. */
  erpLookupTimeoutMs: number;
  reconciliation: {
    batchSize: number;
    /** Minimum age of the last ERP call before an uncertain order is checked; also the cycle lease. */
    settleMs: number;
    maxAttempts: number;
    retry: { baseMs: number; maxMs: number };
  };
  productSync: {
    /** Deadline of each page read from the ERP. */
    timeoutMs: number;
    batchSize: number;
    maxPages: number;
    overlapMs: number;
  };
  /** Time without a successful product sync after which checkout stops selling. */
  erpOutageToleranceMs: number;
  /** Where operations republish DLQ messages; the same queue the outbox relay feeds. */
  queue: Pick<Queue, 'publish'>;
  /** Deadline to publish a DLQ message again. The default lives only in `config.ts`. */
  opsPublishTimeoutMs: number;
  /** One instance per process (or a shared Redis): requests only see each other's entries through it. */
  catalogCache: Cache;
  /** Fresh, stale-while-revalidate and stale-if-error times for the ERP catalog. */
  catalogCacheStrategy: CacheStrategy;
};

/** Production wiring: maps config and infrastructure to use-case dependencies. Tests build `UseCasesDeps` directly. */
export function useCasesDepsFrom({ config, infra, logger }: UseCasesSources): UseCasesDeps {
  return {
    logger,
    meter: infra.telemetry.meter,
    tracer: infra.telemetry.tracer,
    db: infra.database.db,
    erp: infra.erp,
    payments: infra.payments,
    paymentTimeoutMs: config.PAYMENT_TIMEOUT_MS,
    paymentSettlementBatchSize: config.PAYMENT_SETTLEMENT_BATCH_SIZE,
    erpCatalogTimeoutMs: config.ERP_CATALOG_TIMEOUT_MS,
    erpInvoiceTimeoutMs: config.ERP_INVOICE_TIMEOUT_MS,
    erpLookupTimeoutMs: config.ERP_LOOKUP_TIMEOUT_MS,
    reconciliation: {
      batchSize: config.RECONCILIATION_BATCH_SIZE,
      settleMs: config.RECONCILIATION_SETTLE_MS,
      maxAttempts: config.RECONCILIATION_MAX_ATTEMPTS,
      retry: { baseMs: config.RECONCILIATION_RETRY_BASE_MS, maxMs: config.RECONCILIATION_RETRY_MAX_MS },
    },
    productSync: {
      timeoutMs: config.ERP_SYNC_TIMEOUT_MS,
      batchSize: config.PRODUCT_SYNC_BATCH_SIZE,
      maxPages: config.PRODUCT_SYNC_MAX_PAGES,
      overlapMs: config.PRODUCT_SYNC_OVERLAP_MS,
    },
    erpOutageToleranceMs: config.ERP_OUTAGE_TOLERANCE_MS,
    queue: infra.queue,
    opsPublishTimeoutMs: config.OPS_PUBLISH_TIMEOUT_MS,
    catalogCache: infra.catalogCache,
    // The catalog carries prices, which change often: short strategy.
    catalogCacheStrategy: CACHE_STRATEGIES.short,
  };
}

export type CreateUseCasesOptions = {
  /**
   * Reports the backlog read from the database (outbox, DLQ, reconciling orders). One process kind reports
   * it, the API: a separate worker reporting it too would double every series.
   */
  databaseGauges?: boolean;
};

/**
 * Builds the object graph once per process, so every entry point (HTTP, worker) shares the same
 * repositories and use cases.
 */
export function createUseCases(deps: UseCasesDeps, { databaseGauges = true }: CreateUseCasesOptions = {}) {
  const { logger, db, erp, meter, tracer } = deps;
  if (databaseGauges) registerDatabaseGauges({ db, meter, logger });

  const stock = new DrizzleStockRepository(db);

  // Worker: mirrors the ERP stock and price into the store database.
  const syncProducts = new SyncProductsUseCase({
    erp,
    mirror: stock,
    logger,
    ...deps.productSync,
    outageToleranceMs: deps.erpOutageToleranceMs,
    meter,
  });

  // Storefront: products reads availability through the StockReader port, implemented by inventory.
  const listProducts = new ListProductsUseCase({
    erp,
    stock,
    logger,
    erpTimeoutMs: deps.erpCatalogTimeoutMs,
    cache: deps.catalogCache,
    cacheStrategy: deps.catalogCacheStrategy,
    meter,
    tracer,
  });

  // Checkout: price read from the mirror through the ProductPriceReader port, implemented by inventory;
  // stock reservation and order in a single orders-module transaction. No ERP call.
  const orders = new DrizzleOrderRepository(db);
  const placeOrder = new PlaceOrderUseCase({
    prices: stock,
    orders,
    logger,
    maxStaleMs: deps.erpOutageToleranceMs,
    meter,
    tracer,
  });
  const getOrderStatus = new GetOrderStatusUseCase({ orders });
  // Worker: consumes order.placed, authorizes the payment and writes order.paid.
  const authorizePayment = new AuthorizePaymentUseCase({
    orders,
    payments: deps.payments,
    paymentTimeoutMs: deps.paymentTimeoutMs,
    logger,
    meter,
    tracer,
  });
  // Worker: captures or cancels the authorized payments of orders that reached a final status.
  const settlePayments = new SettlePaymentsUseCase({
    orders,
    payments: deps.payments,
    paymentTimeoutMs: deps.paymentTimeoutMs,
    batchSize: deps.paymentSettlementBatchSize,
    logger,
    meter,
  });
  // Worker: consumes order.paid and invoices the order in the ERP.
  const handleOrderPaid = new HandleOrderPaidUseCase({
    orders,
    erp,
    erpTimeoutMs: deps.erpInvoiceTimeoutMs,
    logger,
    meter,
    tracer,
  });

  // Worker: settles orders whose invoice outcome is unknown, asking the ERP before invoicing again.
  const reconcileOrders = new ReconcileOrdersUseCase({
    orders,
    erp,
    logger,
    lookupTimeoutMs: deps.erpLookupTimeoutMs,
    invoiceTimeoutMs: deps.erpInvoiceTimeoutMs,
    ...deps.reconciliation,
    meter,
    tracer,
  });

  // Devtools: forces a worker outcome; the app exposes it only outside production.
  const forceOrderStatus = new ForceOrderStatusUseCase({ orders });

  // Operations (devtools for now): settle orders the reconciliation gave up on.
  const orderOps = {
    listStuckOrders: new ListStuckOrdersUseCase({ orders, maxAttempts: deps.reconciliation.maxAttempts }),
    restartReconciliation: new RestartReconciliationUseCase({ orders, logger, tracer }),
    resolveOrder: new ResolveOrderUseCase({ orders, logger, tracer }),
  };

  // Operations (devtools for now): act on the DLQ.
  const deadLetters = new DrizzleDeadLetterAdminRepository(db);
  const reprocessDeadLetter = new ReprocessDeadLetterUseCase({
    deadLetters,
    queue: deps.queue,
    publishTimeoutMs: deps.opsPublishTimeoutMs,
    logger,
  });
  const operations = {
    listDeadLetters: new ListDeadLettersUseCase({ deadLetters }),
    reprocessDeadLetter,
    reprocessDeadLetters: new ReprocessDeadLettersUseCase({
      deadLetters,
      reprocessOne: reprocessDeadLetter,
      logger,
    }),
    discardDeadLetter: new DiscardDeadLetterUseCase({ deadLetters, logger }),
  };

  return {
    listProducts,
    placeOrder,
    getOrderStatus,
    authorizePayment,
    handleOrderPaid,
    settlePayments,
    reconcileOrders,
    syncProducts,
    forceOrderStatus,
    operations,
    orderOps,
  };
}

export type UseCases = ReturnType<typeof createUseCases>;
