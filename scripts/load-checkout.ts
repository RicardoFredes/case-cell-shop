// Load run for POST /checkout against a running API (`make up`): `pnpm load:checkout --help`.
// Measures what the checkout path sustains: price read from the mirror, atomic reservation, order and
// outbox event in one transaction. Only native APIs, so it needs no dependency and never runs in the tests.
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    total: { type: 'string', default: '2000' },
    concurrency: { type: 'string', default: '50' },
    products: { type: 'string', default: '10' },
    'no-restock': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  console.log(`Uso: pnpm load:checkout [opções]

  --url <base>         API no ar (padrão http://localhost:3000)
  --total <n>          total de checkouts (padrão 2000)
  --concurrency <n>    requests simultâneos (padrão 50)
  --products <n>       produtos diferentes; 1 disputa a mesma linha de estoque (padrão 10)
  --no-restock         não ajusta o saldo no ERP simulado antes da rodada`);
  process.exit(0);
}

const REQUEST_TIMEOUT_MS = 10_000;
const baseUrl = values.url.replace(/\/$/, '');
const total = positiveInt('total', values.total);
const concurrency = positiveInt('concurrency', values.concurrency);
const productCount = positiveInt('products', values.products);

type Product = { id: string; priceCents: number; availableQuantity: number };

function positiveInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    console.error(`--${name} precisa ser um inteiro positivo, recebi "${raw}"`);
    process.exit(1);
  }
  return value;
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await request(path, init);
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path} respondeu ${res.status}`);
  return (await res.json()) as T;
}

async function listProducts(): Promise<Product[]> {
  const body = await json<{ data: { items: Product[] } }>(`/products?limit=${Math.min(productCount, 100)}`);
  return body.data.items;
}

/**
 * Puts enough stock in the simulated ERP for every checkout to be accepted and syncs the mirror, so the run
 * measures the write path instead of `409 OUT_OF_STOCK`. Needs the devtools routes of a process that runs
 * the worker (`make up`); elsewhere the run goes on with the stock there is.
 */
async function restock(products: Product[]): Promise<void> {
  // Twice the share of each product: the storefront number is cached and does not count the units still
  // reserved by orders of an earlier run that the worker has not invoiced yet.
  const perProduct = 2 * Math.ceil(total / products.length);
  const post = { method: 'POST' };
  // A cycle first, so the stock about to be set carries the newest ERP timestamp the mirror has seen.
  await json('/devtools/products/sync/run', post);
  for (const product of products) {
    await json(`/devtools/erp/products/${product.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stockOnHand: product.availableQuantity + perProduct }),
    });
  }
  await json('/devtools/products/sync/run', post);
}

function percentile(sorted: number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}

const products = await listProducts();
if (products.length === 0) {
  console.error('a vitrine não devolveu produtos');
  process.exit(1);
}
if (!values['no-restock']) {
  await restock(products).catch((err: unknown) => {
    console.warn(`sem ajuste de saldo (${err instanceof Error ? err.message : err}); sigo com o saldo atual`);
  });
}

const latenciesMs: number[] = [];
const statuses = new Map<string, number>();
let next = 0;

async function runCheckouts(): Promise<void> {
  while (next < total) {
    const product = products[next++ % products.length];
    if (!product) return;
    const startedAt = performance.now();
    let status: string;
    try {
      const res = await request('/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({
          items: [{ productId: product.id, quantity: 1, expectedUnitPriceCents: product.priceCents }],
        }),
      });
      // Drained so the connection goes back to the pool.
      await res.arrayBuffer();
      status = String(res.status);
    } catch (err) {
      status = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network_error';
    }
    latenciesMs.push(performance.now() - startedAt);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  }
}

const startedAt = performance.now();
await Promise.all(Array.from({ length: concurrency }, runCheckouts));
const elapsedSeconds = (performance.now() - startedAt) / 1000;

latenciesMs.sort((a, b) => a - b);
const ms = (value: number) => `${value.toFixed(1)} ms`;
console.log(`checkouts: ${total} · concorrência: ${concurrency} · produtos: ${products.length}`);
console.log(`duração: ${elapsedSeconds.toFixed(2)} s · ${(total / elapsedSeconds).toFixed(0)} req/s`);
console.log(
  `latência: p50 ${ms(percentile(latenciesMs, 0.5))} · p95 ${ms(percentile(latenciesMs, 0.95))} · p99 ${ms(percentile(latenciesMs, 0.99))}`,
);
console.log(
  `status: ${[...statuses.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, count]) => `${status}=${count}`)
    .join(' · ')}`,
);
