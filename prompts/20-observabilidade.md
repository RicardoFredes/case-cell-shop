# 20 - Observabilidade: métricas e traces com OpenTelemetry

## Objetivo
Hoje o serviço só tem logs estruturados. Não dá para responder, sem ler log, perguntas como:
- quanto tempo o checkout leva no p99;
- quantos pedidos estão indo para `RECONCILING`;
- quantos eventos estão parados no outbox;
- quanto a DLQ cresceu.

Também não dá para seguir uma compra do `POST /checkout` até o faturamento no worker.

Este passo instrumenta os fluxos com **OpenTelemetry**:
- **Métricas** expostas em `GET /metrics` no formato Prometheus.
- **Traces** exportados via OTLP quando `OTEL_EXPORTER_OTLP_ENDPOINT` estiver definido (`make up-obs` sobe o
  Jaeger). Sem a variável, o tracer é no-op.

**Os módulos usam só a API (`@opentelemetry/api`); o SDK e os exporters ficam no composition root.** Assim,
trocar Prometheus por Datadog ou por um Collector muda só a montagem, não os módulos.

**Pré-requisitos:**
- `src/infra/telemetry/logger.ts` (mixin com `requestId` e `correlationId`);
- `docker-compose.yml` com o Jaeger no profile `observability` e `OTEL_EXPORTER_OTLP_ENDPOINT`;
- passos 15 a 19: outbox, queue, faturamento, retry e DLQ, reconciliação (`ReconcileOrdersUseCase` e o
  `PeriodicTask` em `src/shared/async/periodic-task.ts`).

## Escopo
- `MeterProvider` com exporter Prometheus e `GET /metrics`.
- `TracerProvider` com exporter OTLP, ligado pela variável.
- Middleware HTTP com span de servidor e métrica de duração.
- Métricas e spans dos fluxos: vitrine, ERP, checkout, outbox, queue, faturamento e reconciliação.
- O trace do checkout continua no worker, passando pelo outbox.
- `trace_id` e `span_id` nos logs.
- Fica de fora:
  - auto-instrumentação de `pg` e `ioredis`: os spans são manuais. Fica em "Melhorias se der tempo" no
    README, com o custo e o limite;
  - métricas de runtime do Node (CPU, memória, event loop);
  - export de métricas via OTLP (Datadog Agent, Collector);
  - alertas e dashboards (passo 22, Operação);
  - proteger o `/metrics` (fica exposto como os health checks; documentado no README).

## Requisitos

### 1. Providers e montagem (`src/infra/telemetry/`)
- `createTelemetry({ serviceName, otlpEndpoint?, logger })` devolve `{ meter, tracer, metricsHandler,
  shutdown }`:
  - `MeterProvider` com `PrometheusExporter` em modo `preventServerStart`: o Hono serve o `/metrics`, sem o
    servidor HTTP próprio do exporter;
  - `TracerProvider` com `BatchSpanProcessor` + `OTLPTraceExporter` (HTTP) só quando `otlpEndpoint`
    existir; sem ele, nenhum span sai do processo;
  - propagador W3C Trace Context e context manager com `AsyncLocalStorage`.
- **Sem provider global de métricas:** o `Meter` é injetado. Cada app de teste tem o seu, sem vazar
  métricas entre testes. O tracer usa o registro global da API, porque é ele que propaga o contexto entre
  chamadas assíncronas.
- `composition/infra.ts` cria a telemetria primeiro e a fecha por último: o `shutdown` faz o flush de spans
  e métricas.
- Config: `OTEL_EXPORTER_OTLP_ENDPOINT` (URL opcional) em `config.ts` e `.env.example`. O
  `OTEL_SERVICE_NAME` já existe.
- Dependências novas:
  - `@opentelemetry/api`;
  - `@opentelemetry/sdk-metrics`;
  - `@opentelemetry/exporter-prometheus`;
  - `@opentelemetry/sdk-trace` (o `sdk-trace-node` e o `sdk-trace-base` foram descontinuados na versão 3);
  - `@opentelemetry/context-async-hooks` e `@opentelemetry/core` (context manager e propagador W3C, que o
    `sdk-trace-node` registrava);
  - `@opentelemetry/exporter-trace-otlp-http`;
  - `@opentelemetry/resources`;
  - `@opentelemetry/semantic-conventions`;
  - `@hono/otel`: middleware oficial do Hono para o span e as métricas de cada request (item 3).
- **Sem `@opentelemetry/sdk-node`:** ele junta providers e exporters numa chamada, mas registra tudo global
  (inclusive o `MeterProvider`) e traz dependências que este passo não usa. Os providers são montados à mão.

### 2. `GET /metrics`
- Formato de exposição do Prometheus (`text/plain; version=0.0.4`), sem envelope.
- Declarado no OpenAPI com a tag `infra`.

### 3. HTTP (`@hono/otel`)
- `httpInstrumentationMiddleware` do `@hono/otel`, registrado no `app.ts` antes das rotas, recebendo
  `tracerProvider` e `meterProvider` da telemetria (nunca os globais).
- **Span de servidor** por request: nome com o template da rota, continua o `traceparent` recebido no
  header, atributos semânticos (`http.request.method`, `http.route`, `http.response.status_code`) e status
  de erro em `5xx`.
- **Métricas:** `http.server.request.duration` (histogram, segundos) e `http.server.active_requests`.
- `http.route` é o **template** (`/orders/:orderId/status`), nunca o caminho real. Rota inexistente não pode
  criar uma série por caminho.
- O `/metrics` não mede a si mesmo.
- O `@hono/otel` fica num middleware fino em `src/shared/http/middlewares/telemetry.ts`, que pula o `/metrics`
  e troca o padrão catch-all (`/*`) das rotas inexistentes por `http.route="unmatched"`.
- **Primeira fatia do passo, antes de qualquer outra:** confirmar com um teste que o `@hono/otel`
  1. usa o `meterProvider` injetado (dois apps não compartilham métricas);
  2. grava o template em `http.route`;
  3. não cria uma série por caminho em rota inexistente.

  Se algum desses falhar, o passo usa um middleware próprio em `src/shared/http/middlewares/telemetry.ts`, com
  o mesmo contrato (rota inexistente vira `http.route="unmatched"`), e registra o motivo nas observações.

### 4. Helper de span (`src/shared/observability/with-span.ts`)
- `withSpan(tracer, name, fn, attributes?)`:
  1. cria um span filho do contexto ativo;
  2. registra a exceção e marca status de erro quando `fn` lança, e repropaga o erro original;
  3. fecha o span e devolve o resultado.
- Sem exporter, funciona igual e não custa nada.

### 5. Métricas e spans dos fluxos
Atributos só com valores de conjunto fechado: **nunca** `orderId`, `productId`, `eventId` ou caminho real.

| Fluxo | Métrica (tipo) | Atributos | Span |
|---|---|---|---|
| Vitrine | `catalog.cache.lookups` (counter) | `outcome`: `hit`, `miss`, `stale`, `revalidated`, `fallback`, `unavailable` | `products.list` |
| ERP | `erp.client.duration` (histogram, s) | `erp.operation`; `outcome`: `success`, `error`, `timeout`, `rejected` | `erp.<operation>` |
| Checkout | `checkout.results` (counter) | `outcome`: `placed`, `replayed`, `out_of_stock`, `price_changed`, `product_not_found`, `pricing_unavailable`, `idempotency_key_reused`, `error` | `checkout.place_order` |
| Outbox | `outbox.events.pending` e `outbox.oldest_pending.age` (gauges observáveis, s) | — | `outbox.relay_cycle` (só quando publica) |
| Queue | `queue.messages` (counter); `queue.message.duration` (histogram, s) | `message.type`; `outcome`: `processed`, `retry_scheduled`, `dead_lettered` | `queue.process <type>` |
| Queue | `queue.depth` (gauge observável) | `state`: `ready`, `waiting_retry` | — |
| DLQ | `dead_letter.messages` (gauge observável) | — | — |
| Faturamento | `orders.invoicing.outcomes` (counter) | `outcome`: `invoiced`, `rejected`, `uncertain`, `not_recorded` | `orders.invoice` |
| Reconciliação | `orders.reconciliation.outcomes` (counter) | `outcome`: `invoiced`, `reinvoiced`, `failed`, `retried`, `exhausted` | `orders.reconcile_cycle` (só quando há candidatos) e `orders.reconcile` por pedido |
| Reconciliação | `orders.reconciling` (gauge observável) | — | — |

- **ERP:** um decorator `ObservedErpService implements ErpService` em `src/infra/erp/` mede e cria o span de
  cada chamada, nas quatro operações (`listProducts`, `getProductsByIds`, `createInvoice` e
  `findInvoiceByOrderId`). Ele fica por fora do `UnstableErpService`, para medir também as falhas simuladas e
  as chamadas presas em devtools. O
  `timeout` é o abort pelo `signal`, e o `rejected` é o `ErpInvoiceRejectedError`.
- **Gauges observáveis do banco** (outbox, DLQ e pedidos em `RECONCILING`): a consulta roda no scrape, com timeout de 1 s. Se falhar,
  a série some naquele scrape e o erro vai para um log `telemetry.gauge_failed` (`warn`). O scrape nunca
  falha.
- Os use cases recebem o `Meter` (tipo da API) pelo construtor e criam os instrumentos no construtor.
  `createUseCases` repassa o `meter` de `UseCasesDeps`.

### 6. Trace do checkout até o worker
- O checkout grava o contexto do trace ativo (W3C `traceparent` e `tracestate`) no evento do outbox, na
  coluna nova `trace_context jsonb null` (migration `0008`).
- O relay copia o contexto para a `QueueMessage` (campo opcional `traceContext`).
- O consumer abre o span `queue.process order.placed` como **filho** desse contexto. O faturamento aparece
  no mesmo trace do `POST /checkout`, com o tempo que o evento esperou no outbox.
- Evento sem `trace_context` (gravado antes deste passo) abre um trace novo.

### 7. Logs com trace
- O mixin do logger acrescenta `traceId` e `spanId` quando há span ativo e amostrado.
- O `correlationId` continua como está: ele existe mesmo sem tracing ligado.

## Testes
Seguem a skill `.claude/skills/testing/SKILL.md`: escritos comentados primeiro e revisados antes da
implementação. Os testes leem as métricas por um helper `test/helpers/telemetry.ts`, que cria um
`MeterProvider` com leitor em memória e um tracer com exporter em memória.

**Unit** (`with-span.spec.ts`):
- `fn` que lança → o span termina com status de erro e a exceção registrada, e o erro original é
  repropagado.
- `fn` que resolve → devolve o resultado e o span é filho do contexto ativo.

**Unit** (`observed-erp.service.spec.ts`):
- Abort pelo `signal` → `outcome: timeout`; `ErpInvoiceRejectedError` → `rejected`; outro erro → `error`;
  sucesso → `success`. O erro é repropagado sem mudança.

**Unit** (use cases existentes): cada um com uma asserção nova sobre o contador do seu desfecho, sem
repetir os cenários já cobertos:
- `PlaceOrderUseCase`: um caso por `outcome` de `checkout.results`;
- `ListProductsUseCase`: `hit` e `stale`;
- `HandleOrderPlacedUseCase`: `invoiced`, `uncertain` e `not_recorded`;
- `ReconcileOrdersUseCase`: `reinvoiced` e `exhausted`;
- `MemoryQueue`: `retry_scheduled` e `dead_lettered`.

**Integration** (`test/http/metrics.test.ts`):
- `GET /metrics` responde `200` com o `content-type` do Prometheus.
- Duas requests para `/orders/{id}/status` com ids diferentes geram **uma** série com
  `http_route="/orders/:orderId/status"` e contagem 2.
- Requests para dois caminhos inexistentes diferentes não criam uma série por caminho.
- Dois apps não compartilham métricas.
- `outbox_events_pending` mostra os eventos pendentes; com o banco fora, o `/metrics` responde `200` sem a
  série.

**Integration** (`test/orders/order-trace.test.ts`, exporter em memória): checkout com header `traceparent`,
relay e worker → os spans `checkout.place_order`, `queue.process order.placed`, `orders.invoice` e
`erp.createInvoice` têm o mesmo `traceId` do header.

## Restrições
- **NÃO** usar `orderId`, `productId`, `eventId` ou caminho real como atributo de métrica: cada valor novo
  vira uma série nova no Prometheus.
- **NÃO** registrar `MeterProvider` global.
- **NÃO** importar SDK ou exporter fora de `src/infra/telemetry/` e do composition root: os módulos veem só
  `@opentelemetry/api`.
- **NÃO** deixar o `/metrics` falhar por causa de uma dependência: gauge que não consegue ler fica sem série
  naquele scrape.
- **NÃO** ligar auto-instrumentação.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, também com `TEST_DATABASE_URL`.
2. Com `make dev`, depois de um checkout, `curl localhost:3000/metrics` mostra:
   - `http_server_request_duration_count` com `http_route="/checkout"` (o exporter não acrescenta a unidade ao nome);
   - `checkout_results_total{outcome="placed"}`;
   - `orders_invoicing_outcomes_total{outcome="invoiced"}`;
   - depois de um pedido em `RECONCILING` resolvido por `POST /devtools/reconciliation/run`,
     `orders_reconciliation_outcomes_total` com o desfecho.
3. Com `make up-obs`, um checkout aparece no Jaeger (`http://localhost:16686`) como um trace só, do
   `POST /checkout` até o `erp.createInvoice` no worker.
4. Os logs do checkout e do worker trazem o mesmo `traceId`.
5. README, seção nova "Observabilidade":
   - as métricas (a tabela acima, resumida) e por que os atributos são de conjunto fechado;
   - como ver os traces no Jaeger;
   - o que ficou de fora (auto-instrumentação, runtime, OTLP de métricas, proteção do `/metrics`).
