# Observabilidade

Métricas e traces com **OpenTelemetry**. Os módulos usam só a API (`@opentelemetry/api`); o SDK e os
exporters ficam no composition root (`src/infra/telemetry/telemetry.ts`). Trocar o destino (Datadog, um
Collector) muda só a montagem.

## Métricas (`GET /metrics`)

Formato do Prometheus, servido pela própria API. O exporter não acrescenta a unidade ao nome: um histogram
de segundos sai como `http_server_request_duration_count`, `_sum` e `_bucket`.

| Fluxo | Métrica | Atributos |
|---|---|---|
| HTTP | `http_server_request_duration` (s), `http_server_active_requests` | método, rota (template) e status |
| Vitrine | `catalog_cache_lookups_total` | `outcome`: `hit`, `miss`, `stale`, `revalidated`, `fallback`, `unavailable` |
| ERP | `erp_client_duration` (s) | `erp_operation`; `outcome`: `success`, `error`, `timeout`, `rejected` |
| Checkout | `checkout_results_total` | `outcome`: `placed`, `replayed`, `out_of_stock`, `price_changed`, `product_not_found`, `pricing_unavailable`, `idempotency_key_reused`, `error` |
| Queue | `queue_messages_total`, `queue_message_duration` (s), `queue_depth` (só no modo em memória; com RabbitMQ, a profundidade vem do broker, pelo `rabbitmq_prometheus`) | `message_type`, `outcome` (`processed`, `retry_scheduled`, `dead_lettered`); `state` (`ready`, `waiting_retry`) |
| Pagamento | `orders_payment_outcomes_total`, `orders_payment_settlements_total` | `outcome`: `authorized`, `uncertain` na autorização; `captured`, `cancelled`, `failed` na captura |
| Faturamento | `orders_invoicing_outcomes_total` | `outcome`: `invoiced`, `rejected`, `uncertain`, `not_recorded` |
| Reconciliação | `orders_reconciliation_outcomes_total` | `outcome`: `invoiced`, `reinvoiced`, `failed`, `retried`, `exhausted` |
| Sync de produtos | `products_sync_applied_total`, `products_sync_failures_total` | `reason` nas falhas: `timeout`, `error` |
| Backlog (banco) | `outbox_events_pending`, `outbox_oldest_pending_age` (s), `dead_letter_messages`, `orders_reconciling`, `products_sync_age` (s desde o último sync com sucesso; fora da série enquanto nenhum sync rodou) | — |

- **Atributos só de conjunto fechado:** nunca `orderId`, `productId`, `eventId` ou o caminho real. Cada
  valor novo vira uma série nova no Prometheus, e um id por pedido faria a memória crescer sem limite. Por
  isso a rota é o template (`/orders/:orderId/status`), e um caminho que nenhuma rota atende vira
  `http_route="unmatched"`.
- **Backlog lido a cada scrape:** as métricas do banco são uma consulta por scrape, com timeout de 1 s. Se
  o banco não responder, essas séries ficam fora daquele scrape (log `telemetry.gauge_failed`) e o
  `/metrics` continua `200`.
- **Um `MeterProvider` por app, sem global:** cada teste tem o seu e lê as métricas como o Prometheus leria
  (`test/helpers/telemetry.ts`).
- O HTTP é medido pelo `@hono/otel`; o `/metrics` não mede a si mesmo.

## Traces

Ligados por `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP/HTTP); sem a variável, o tracer é no-op e nenhum span sai
do processo.

```bash
make up-obs                       # API + PostgreSQL + Redis + Grafana (LGTM)
# faça um checkout e abra http://localhost:3001: Explore > Tempo, serviço case-cell-shop
```

O roteiro completo, com checkouts de trace id fixo, a leitura do `/metrics` e um faturamento incerto
resolvido pela reconciliação, está em [`http/observability.http`](../http/observability.http).

- **Um trace por compra, do checkout ao ERP:** o checkout grava o trace ativo no evento do outbox
  (`trace_context`), o relay o copia para a mensagem e o consumer abre o span `queue.process order.placed`
  como filho dele. No Tempo, o `POST /checkout`, o `orders.invoice` do worker e o `erp.createInvoice`
  aparecem na mesma linha, com o tempo que o evento esperou no outbox. Um `traceparent` recebido no header
  é continuado.
- **Spans:** `checkout.place_order`, `products.list`, `erp.<operação>` (por fora das falhas simuladas, que
  também são medidas), `outbox.relay_cycle` e `orders.reconcile_cycle` (só quando há trabalho),
  `queue.process <tipo>`, `orders.invoice` e `orders.reconcile`.
- **Logs com trace:** dentro de um span amostrado, cada linha de log traz `traceId` e `spanId`. O
  `correlationId` continua: ele existe mesmo com os traces desligados.

**O que ficou de fora:**
- auto-instrumentação de `pg` e `ioredis` (ver [Melhorias se der tempo](#melhorias-se-der-tempo));
- métricas de runtime do Node (CPU, memória, event loop);
- export de métricas por OTLP: hoje só o scrape do Prometheus;
- proteção do `/metrics`: fica aberto como o `/health`, para o scraper da rede interna. Exposto à internet,
  precisa de autenticação ou de ficar fora do ingress público;
- persistência da stack: os dados do Grafana somem quando o container `lgtm` é recriado.

## Grafana: métricas, logs e traces juntos

O `make up-obs` sobe a imagem `grafana/otel-lgtm` (Grafana, Prometheus, Loki, Tempo e um OpenTelemetry
Collector, já ligados entre si) em **http://localhost:3001**, sem login. A configuração versionada fica em
[`observability/`](../observability/) e nenhum código da API depende dela.

| Sinal | Como chega | Onde ver |
|---|---|---|
| Métricas | O Prometheus faz scrape do `GET /metrics` da API a cada 5 s; com o RabbitMQ, também de cada réplica do worker e das filas do broker | Painel **CaseCellShop** |
| Logs | O Collector lê o stdout da API nos arquivos de log do Docker (driver `json-file`) e manda para o Loki | Explore > Loki, `{service_name="case-cell-shop"}` |
| Traces | A API manda por OTLP para o Collector, que entrega ao Tempo | Explore > Tempo, ou o link a partir de um log |

- **Do gráfico ao trace:** no painel, um pico de latência ou de `uncertain` aponta o minuto; a linha "Logs"
  (ou o Explore > Loki) mostra as linhas daquele momento, com `event`, `orderId` e `correlationId` como
  campos; o link **Trace** de cada linha abre o trace no Tempo. No sentido contrário, um span no Tempo abre
  os logs dele ("Logs for this span").
- **Só as linhas da API:** o Collector lê os logs de todos os containers e guarda só o JSON com
  `service: case-cell-shop`. O `traceId` e o `spanId` do log viram o trace do registro, e é isso que liga o
  log ao Tempo. O formato do stdout não mudou: ele continua sendo o contrato dos alertas.
- **Painel:** HTTP (taxa, 5xx e latência por rota), checkout e cache da vitrine por desfecho, ERP (p99 e
  falhas por operação), worker, faturamento e reconciliação, backlog no banco e os logs `warn` ou piores.
  Os eventos aparecem em barras por minuto.
- **Com `make dev`** (API fora do Docker): `docker compose --profile observability up -d lgtm` e
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 make dev` levam só os traces ao Grafana. O scrape e a
  leitura dos logs pegam a API do compose.
- **Em produção** cada peça seria um serviço próprio, com retenção e alta disponibilidade, ou uma plataforma
  gerenciada (Grafana Cloud, Datadog). Para o Datadog, o Agent ocupa o lugar do Collector: recebe o OTLP,
  lê o stdout dos containers e faz scrape do `/metrics`; a API não muda.

## Melhorias se der tempo

Itens avaliados e deixados para o fim, com o motivo.

- **Auto-instrumentação do OpenTelemetry para `pg` e `ioredis`:** os traces da observabilidade usam spans
  manuais. Com a auto-instrumentação, cada query apareceria no trace, inclusive o tempo esperando lock na
  reserva de estoque, que é o ponto quente do checkout sob concorrência.
  - **Custo:** um `src/instrumentation.ts` carregado com `node --import` antes do app (dev, `Dockerfile` e
    start de produção), com o `TracerProvider` registrado ali, e não no composition root. Como o projeto é
    ESM, isso depende de hooks de loader do Node e pede uma validação antes.
  - **Limite:** o PGlite (testes e `make dev` sem `DATABASE_URL`) não é instrumentado; os spans de query
    aparecem só com PostgreSQL (`make up-obs`).
  - **`http` fica de fora** mesmo nesse caso: o span de servidor já sai do middleware, com o template da
    rota, e o ERP fake roda no mesmo processo, sem chamada HTTP de saída.
