import type { Meter } from '@opentelemetry/api';
import type { AppDatabase } from '@/infra/database/client.js';
import { countDeadLetters, readOutboxBacklog } from '@/infra/database/database-gauges.js';
import type { Logger } from '@/infra/telemetry/logger.js';
import { DrizzleStockRepository } from '@/modules/inventory/index.js';
import { countReconcilingOrders } from '@/modules/orders/index.js';
import { registerQueryGauges } from '@/shared/observability/query-gauges.js';

/** A scrape waits at most this for each read; past it, the series is left out of that scrape. */
const GAUGE_READ_TIMEOUT_MS = 1_000;

/** Backlogs read from the database on every scrape: what alerts look at when the async flow stalls. */
export function registerDatabaseGauges({
  db,
  meter,
  logger,
}: {
  db: AppDatabase;
  meter: Meter;
  logger: Logger;
}) {
  const common = { meter, logger, timeoutMs: GAUGE_READ_TIMEOUT_MS };
  registerQueryGauges({
    ...common,
    source: 'outbox',
    gauges: {
      pending: { name: 'outbox.events.pending', description: 'Eventos do outbox ainda não publicados' },
      oldestAgeSeconds: {
        name: 'outbox.oldest_pending.age',
        description: 'Idade do evento pendente mais antigo do outbox',
        unit: 's',
      },
    },
    read: () => readOutboxBacklog(db),
  });
  registerQueryGauges({
    ...common,
    source: 'dead_letter',
    gauges: { count: { name: 'dead_letter.messages', description: 'Mensagens na DLQ ainda sem desfecho' } },
    read: async () => ({ count: await countDeadLetters(db) }),
  });
  registerQueryGauges({
    ...common,
    source: 'orders_reconciling',
    gauges: { count: { name: 'orders.reconciling', description: 'Pedidos em RECONCILING' } },
    read: async () => ({ count: await countReconcilingOrders(db) }),
  });
  const stock = new DrizzleStockRepository(db);
  registerQueryGauges({
    ...common,
    source: 'product_sync',
    gauges: {
      ageSeconds: {
        name: 'products.sync.age',
        description: 'Tempo desde o último sync de produtos com sucesso',
        unit: 's',
      },
    },
    read: async () => {
      const ageMs = await stock.syncAgeMs();
      return { ageSeconds: ageMs === null ? null : ageMs / 1000 };
    },
  });
}
