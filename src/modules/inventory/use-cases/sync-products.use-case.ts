import type { Counter, Meter } from '@opentelemetry/api';
import type { ErpProduct, ErpService } from '@/infra/erp/index.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import type { ProductMirror } from '@/modules/inventory/repositories/stock.repository.js';
import { TimeoutError, withTimeout } from '@/shared/async/with-timeout.js';
import { ALERTABLE_LOG_EVENTS } from '@/shared/observability/log-events.js';
import { noopMeter } from '@/shared/observability/noop.js';

type SyncProductsDeps = {
  erp: Pick<ErpService, 'listProductsUpdatedSince'>;
  mirror: ProductMirror;
  logger: Logger;
  /** Deadline of each page read from the ERP. */
  timeoutMs: number;
  batchSize: number;
  /** Pages per cycle; what is left waits for the next cycle. */
  maxPages: number;
  /** How far before the newest ERP timestamp seen each cycle reads again. */
  overlapMs: number;
  /** Time without a successful cycle after which checkout stops selling. */
  outageToleranceMs: number;
  meter?: Meter;
};

export type ProductSyncSummary = {
  /** Mirror rows whose stock or price changed. */
  applied: number;
  /** Pages read from the ERP. */
  pages: number;
};

/**
 * Keeps the store's mirror of the ERP current: each cycle reads only the products the ERP changed since
 * the newest timestamp already mirrored, and writes stock and price in the same pass. Any number of
 * replicas may run the same cycle: writing a product twice changes nothing.
 */
export class SyncProductsUseCase {
  private readonly deps: SyncProductsDeps;
  private readonly applied: Counter;
  private readonly failures: Counter;

  constructor(deps: SyncProductsDeps) {
    this.deps = deps;
    const meter = deps.meter ?? noopMeter;
    this.applied = meter.createCounter('products.sync.applied', {
      description: 'Produtos com saldo ou preço atualizado pelo sync',
    });
    this.failures = meter.createCounter('products.sync.failures', {
      description: 'Ciclos do sync interrompidos por falha do ERP',
    });
  }

  /** Never throws for an ERP failure: the cycle ends there and the next one resumes from the mirror. */
  async runOnce(): Promise<ProductSyncSummary> {
    const { mirror, batchSize, maxPages, overlapMs, logger } = this.deps;
    const latest = await mirror.latestErpUpdatedAt();
    // The overlap reads again what changed just before the newest timestamp seen: a change the ERP
    // committed late with an older timestamp, or a value the store changed locally in the meantime.
    let since = latest === null ? null : new Date(Date.parse(latest) - overlapMs).toISOString();
    let afterId: string | undefined;
    const summary: ProductSyncSummary = { applied: 0, pages: 0 };

    while (summary.pages < maxPages) {
      let products: ErpProduct[];
      try {
        products = await this.readPage(since, afterId);
      } catch (err) {
        await this.reportFailure(err);
        this.report(summary);
        return summary;
      }
      summary.pages += 1;
      const last = products.at(-1);
      if (last) {
        const { applied, oversold } = await mirror.applyErpProducts(products);
        summary.applied += applied;
        if (oversold.length > 0) {
          logger.warn(
            { event: ALERTABLE_LOG_EVENTS.stockOversold, productIds: oversold },
            'saldo do ERP abaixo do já reservado pela loja',
          );
        }
        since = last.updatedAt;
        afterId = last.id;
      }
      if (products.length < batchSize) break;
    }

    await mirror.markSynced();
    this.report(summary);
    return summary;
  }

  private readPage(since: string | null, afterId: string | undefined): Promise<ErpProduct[]> {
    const { erp, batchSize, timeoutMs } = this.deps;
    return withTimeout(
      (signal) => erp.listProductsUpdatedSince({ since, afterId, limit: batchSize }, { signal }),
      { ms: timeoutMs, operation: 'erp.listProductsUpdatedSince' },
    );
  }

  private report({ applied, pages }: ProductSyncSummary): void {
    if (applied === 0) return;
    this.applied.add(applied);
    this.deps.logger.info({ event: 'products.synced', applied, pages }, 'espelho atualizado com o ERP');
  }

  /**
   * One failed cycle heals by itself (`warn`). Past the outage tolerance the mirror is too old to sell on
   * and checkout is refusing every order: that needs a person (`error`).
   */
  private async reportFailure(err: unknown): Promise<void> {
    const { mirror, outageToleranceMs, logger } = this.deps;
    const reason = err instanceof TimeoutError ? 'timeout' : 'error';
    this.failures.add(1, { reason });
    logger.warn(
      { event: 'products.sync_failed', reason, err },
      'sync com o ERP falhou; tenta de novo no próximo ciclo',
    );

    const ageMs = await mirror.syncAgeMs();
    if (ageMs !== null && ageMs <= outageToleranceMs) return;
    logger.error(
      {
        event: ALERTABLE_LOG_EVENTS.syncStalled,
        ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
      },
      'sem sync com o ERP além da tolerância; o checkout está recusando pedidos',
    );
  }
}
