# 24 - Stack de observabilidade: métricas, logs e traces no Grafana

## Objetivo
Hoje a API produz os três sinais, mas só os traces têm onde ficar:
- **Traces:** vão por OTLP para o Jaeger (`make up-obs`), em memória.
- **Métricas:** o `GET /metrics` existe, mas ninguém o lê. Só se vê o valor do momento, sem histórico, sem
  gráfico de p99 e sem alerta.
- **Logs:** JSON no stdout com `traceId`, lidos só pelo `make logs`. Não há busca nem salto do log para o
  trace.
- Os alertas do passo 21 (Operação) estão só documentados no README, como queries.

Este passo troca o Jaeger pela imagem **`grafana/otel-lgtm`**: um container com OpenTelemetry Collector,
Prometheus (métricas), Loki (logs), Tempo (traces) e Grafana, com os datasources já ligados entre si.
**Decisão central:** o LGTM substitui o Jaeger, não fica ao lado dele. O Tempo recebe os mesmos traces pela
mesma porta OTLP, e só com os três sinais no mesmo Grafana o salto gráfico → log → trace funciona sem copiar
id. **Nenhum código da API muda:** o passo é só infraestrutura, painel e alertas versionados no repositório.

**Simplificação:** a imagem é feita para desenvolvimento e demonstração (dados em `/data` do container, sem
alta disponibilidade). Em produção, cada peça seria um serviço próprio ou uma plataforma gerenciada; o README
documenta.

**Pré-requisitos:**
- passo 20 (Observabilidade): `GET /metrics` no formato do Prometheus, traces por
  `OTEL_EXPORTER_OTLP_ENDPOINT` e logs com `traceId` e `spanId` (`src/infra/telemetry/logger.ts`);
- passo 21 (Operação): seção "Alertas sugeridos" do README e `ALERTABLE_LOG_EVENTS`
  (`src/shared/observability/log-events.ts`);
- `docker-compose.yml` com o serviço `jaeger` no profile `observability` e o alvo `up-obs` do `Makefile`.

Independe do passo 22 (RabbitMQ).

## Escopo
- Serviço `lgtm` no profile `observability` no lugar do `jaeger`.
- Métricas: o Prometheus do LGTM lê o `/metrics` da API.
- Logs: o Collector lê o stdout do container da API e manda para o Loki, com o `trace_id` ligado ao trace.
- Um dashboard versionado, carregado no boot do Grafana.
- As regras de alerta do passo 21, mais as de métrica, versionadas e carregadas no boot.
- `make up-obs`, `http/observability.http` e README atualizados.
- Fica de fora:
  - envio de alerta (Slack, e-mail, webhook): as regras ficam visíveis no Grafana, sem contact point;
  - persistência entre recriações do container: como o Jaeger hoje, os dados somem;
  - export de métricas e logs por OTLP a partir da API (mudaria o código; o scrape e o stdout bastam);
  - auto-instrumentação de `pg` e `ioredis` (continua em "Melhorias se der tempo");
  - instrumentação por eBPF (OBI) e profiling (Pyroscope) que a imagem traz: ficam desligados;
  - Datadog: só uma nota no README sobre o que mudaria.

## Requisitos

### 1. Serviço `lgtm` (`docker-compose.yml`)
- Imagem `grafana/otel-lgtm:0.42.0`, com versão fixada. Substitui o serviço `jaeger`, no mesmo profile
  `observability` e na mesma rede.
- Portas no host:

| Porta do host | Container | Para quê |
|---|---|---|
| `3001` | `3000` | Grafana (a `3000` do host já é da API) |
| `4318` | `4318` | OTLP/HTTP, o mesmo destino que o Jaeger usava |
| `9090` | `9090` | Prometheus, para conferir os targets |

- Grafana com acesso anônimo de admin (padrão da imagem), sem login.
- Arquivos do repositório montados só leitura, numa pasta nova `observability/`:

| Arquivo | Montado em |
|---|---|
| `observability/prometheus.yaml` | `/otel-lgtm/prometheus.yaml` |
| `observability/otelcol-config.yaml` | `/otel-lgtm/otelcol-config.yaml` |
| `observability/grafana/dashboards.yaml` | `/otel-lgtm/grafana/conf/provisioning/dashboards/case-cell-shop.yaml` |
| `observability/grafana/dashboards/case-cell-shop.json` | pasta apontada pelo provider acima |
| `observability/grafana/alerting/case-cell-shop.yaml` | `/otel-lgtm/grafana/conf/provisioning/alerting/case-cell-shop.yaml` |

- Os dois arquivos de config substituem os da imagem inteiros: partem de cópias dos originais da `0.42.0`,
  com só o acréscimo descrito abaixo, para que o resto (OTLP para Prometheus, Tempo e Loki) continue igual.

### 2. Métricas: scrape do `/metrics` (`observability/prometheus.yaml`)
- Cópia do `prometheus.yaml` da imagem, com um `scrape_configs` para o job `case-cell-shop`, alvo
  `api:3000`, `metrics_path: /metrics` e intervalo de 5 s (o checkout de demonstração é curto).
- Timeout do scrape menor que o intervalo; o `/metrics` já tolera o banco fora (as séries do backlog ficam
  de fora daquele scrape).
- O datasource Prometheus da imagem usa `timeInterval: 60s`; o painel contorna com passo mínimo próprio, sem
  mudar o datasource.

### 3. Logs: stdout da API para o Loki (`observability/otelcol-config.yaml`)
- Cópia do `otelcol-config.yaml` da imagem, com um receiver `filelog` no pipeline `logs`, ao lado do `otlp`.
- O compose monta `/var/lib/docker/containers` só leitura no `lgtm` (funciona no Docker Desktop e no Linux).
- O serviço `api` declara o driver de log `json-file`: algumas instalações do Docker usam o driver `local` por
  padrão, que grava em formato binário e o `filelog` não lê.
- O receiver lê os arquivos `*-json.log` e:
  1. abre o envelope do Docker (`log`, `stream`, `time`);
  2. abre o JSON do pino de dentro e **descarta toda linha sem `service` igual a `case-cell-shop`** (as dos
     outros containers e o que não é JSON);
  3. usa `time` do pino como timestamp, `level` como severidade e `msg` como corpo; os demais campos viram
     atributos (`event`, `correlationId`, `orderId`...);
  4. preenche o `trace_id` e o `span_id` do registro a partir de `traceId` e `spanId`, quando existem;
  5. põe `service.name` = `case-cell-shop` no resource, para o Loki indexar por `service_name`.
- Com isso, o datasource Loki da imagem já mostra o link "Trace" pelo `trace_id`, e o Tempo já abre os logs
  de um span (`tracesToLogsV2`). Nada muda nos datasources.
- **NÃO** muda o formato do log da API: o stdout continua sendo o contrato (os alertas do passo 21 dependem
  dele).

### 4. Dashboard (`observability/grafana/dashboards/case-cell-shop.json`)
- Um painel "CaseCellShop", na pasta padrão, com as linhas:

| Linha | Painéis | Fonte |
|---|---|---|
| HTTP | taxa por rota, % de 5xx por rota, p50/p95/p99 por rota | `http_server_request_duration_*` |
| Checkout | desfechos por segundo, empilhados por `outcome` | `checkout_results_total` |
| Vitrine | hit ratio e desfechos do cache | `catalog_cache_lookups_total` |
| ERP | p99 e taxa de `timeout`/`error` por `erp_operation` | `erp_client_duration_*` |
| Worker | mensagens por `outcome`, duração p99, `queue_depth` por `state` | `queue_*` |
| Faturamento | desfechos do faturamento e da reconciliação | `orders_invoicing_outcomes_total`, `orders_reconciliation_outcomes_total` |
| Backlog | `outbox_events_pending`, `outbox_oldest_pending_age`, `dead_letter_messages`, `orders_reconciling` | gauges do banco |
| Logs | linhas `warn` ou pior da API, com o link para o trace | Loki |

- Os nomes de métrica e atributo são os da tabela "Métricas" do README; nenhum nome novo.
- O JSON fica versionado com `uid` estável (`case-cell-shop`), e o provider o carrega como somente leitura.
- Cada painel declara passo mínimo de 15 s (1 min nas barras "por minuto", para as janelas de `increase` não
  se sobreporem): sem isso, o `timeInterval` de 60 s do datasource deixa só um ponto numa demonstração curta.

### 5. Alertas (`observability/grafana/alerting/case-cell-shop.yaml`)
- Grupo `case-cell-shop`, pasta `CaseCellShop`, avaliação a cada 30 s, sem contact point.
- Regras do passo 21, agora reais (sobre o Loki, com os eventos de `ALERTABLE_LOG_EVENTS`):

| Regra | Query | Dispara quando |
|---|---|---|
| Mensagens caindo na DLQ | `event` = `queue.dead_lettered` | mais de 5 em 5 min |
| Pedido sem desfecho | `event` = `order.reconciliation_exhausted` | qualquer ocorrência em 5 min |
| Mensagem perdida | `event` = `queue.dead_letter_failed` | qualquer ocorrência em 5 min |
| DLQ crescendo | `dead_letter_messages` | `delta` positivo em 30 min |

- Regras novas sobre métricas existentes:

| Regra | Query | Dispara quando |
|---|---|---|
| Outbox parado | `outbox_oldest_pending_age` | acima de 30 s por 2 min |
| ERP em timeout | taxa de `erp_client_duration_count{outcome="timeout"}` | acima de 10% das chamadas por 5 min |
| Pedidos incertos acumulando | `orders_reconciling` | acima de 0 por 10 min |

- Os limites acima são o ponto de partida; o README os lista com o motivo de cada um.
- A tabela "Alertas sugeridos" do README passa a apontar para estas regras, mantendo o exemplo do Datadog.

### 6. Montagem
- `Makefile`: `OTLP_JAEGER` vira `OTLP_COLLECTOR` (`http://lgtm:4318`); o `up-obs` diz "Grafana em
  http://localhost:3001".
- `docker-compose.yml`: comentário do `OTEL_EXPORTER_OTLP_ENDPOINT` cita o Collector do LGTM.
- `make dev` com o LGTM do Docker (`docker compose --profile observability up -d lgtm` e
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`): só os traces chegam; métricas e logs exigem a API no
  compose. O README e o `.http` dizem isso.
- `http/observability.http`: o cabeçalho e as instruções passam do Jaeger para o Grafana (Explore → Tempo
  para o trace id, painel "CaseCellShop" para as métricas, Explore → Loki para os logs). Os cenários não
  mudam.
- README, seção "Observabilidade": como subir, o que cada peça faz, os três saltos (gráfico → log → trace),
  as regras de alerta e o que mudaria em produção ou com o Datadog. "O que ficou de fora" perde o item
  "dashboards".
- `prompts/00-roteiro.md`: linha do passo 24.

## Testes
O passo não muda código da API, então não há teste novo de unidade nem de integração. A suíte continua
verde sem mudança.

A prova é o roteiro manual (Critérios de Conclusão), rodado com `make up-obs`.

## Restrições
- **NÃO** mexer em `src/`: nenhuma métrica, log ou span novo. Se o painel precisar de algo que não existe,
  anote no README como evolução.
- **NÃO** manter o Jaeger ao lado: duas UIs para os mesmos traces e envio duplicado.
- **NÃO** usar `latest` na imagem.
- **NÃO** reescrever os configs da imagem do zero: copiar os da `0.42.0` e acrescentar só o necessário.
- **NÃO** ligar OBI nem Pyroscope.
- **NÃO** configurar contact point nem guardar segredo no repositório.
- **NÃO** renomear eventos de `ALERTABLE_LOG_EVENTS`: as regras dependem deles.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. `make up-obs` sobe API, PostgreSQL, Redis e `lgtm`; `http://localhost:3001` abre o Grafana sem login, com
   o painel "CaseCellShop" na lista.
3. `http://localhost:9090/targets` mostra o job `case-cell-shop` `UP`.
4. Depois do cenário 1 do `http/observability.http`, o painel mostra o checkout `placed`, a chamada ao ERP e
   a mensagem `processed`.
5. No Explore → Tempo, o trace `0b5e7a11ce00000000000000000000a1` mostra a mesma cascata de spans que o
   Jaeger mostrava, e "Logs for this span" traz `checkout.placed` e `order.invoiced`.
6. No Explore → Loki, `{service_name="case-cell-shop"}` traz só as linhas da API, com `event` como atributo,
   e a linha `checkout.placed` tem o link "Trace" que abre o mesmo trace.
7. Depois do cenário 4, o painel mostra `orders_reconciling` em 1 e de volta a 0, e o ERP com `timeout`.
8. Com o ERP em `invoice-lost-response` e `RECONCILIATION_MAX_ATTEMPTS` esgotado, a regra "Pedido sem
   desfecho" fica `Firing` em Alerting → Alert rules.
