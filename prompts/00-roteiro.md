# 00 - Roteiro

Ordem dos passos da construção do serviço. Cada passo vira um `prompts/NN-assunto.md`, aprovado antes do
código, e fecha com testes verdes e commits atômicos na `develop`. O status e os commits de cada passo
ficam no índice ([`PROMPTS.md`](../PROMPTS.md)).

## Regra principal: contrato + injeção de dependência

Toda dependência externa (ERP, cache, queue) segue o mesmo desenho:

1. **Contrato:** uma `interface`, como `ErpService`, `Cache` ou `Queue`, que diz o que a dependência faz.
2. **Implementação simples primeiro:** fake ou em memória, que funciona de verdade, como `FakeErpService`
   ou `MemoryCache`.
3. **Injeção:** só o composition root (`src/composition/`) cria a implementação e a entrega pelo
   construtor. Casos de uso dependem só do contrato.
4. **Implementação real depois,** em passo próprio, como Redis ou RabbitMQ: troca-se o que o composition
   root injeta, sem mexer em caso de uso nem em teste de regra.
5. **Testes** usam a implementação simples ou um dublê que implementa o contrato (ex.: um ERP que
   sempre dá timeout).

O banco é exceção: um repositório só (Drizzle), e o "em memória" é o PGlite.

## De onde vem cada dado

| Dado | Fonte | Uso |
|---|---|---|
| Catálogo e preço | ERP (fake) | Vitrine lê pelo cache; checkout lê o preço direto do ERP, nunca do cache |
| Estoque vendável | Banco da loja (módulo `inventory`) | Vitrine mostra; checkout decide pela reserva atômica |
| Pedidos, idempotência, outbox, DLQ | Banco da loja | — |

## Passos

| # | Passo | Entrega |
|---|---|---|
| 01 | [Setup](01-setup.md) | Arquitetura modular, stack, Docker, logs estruturados |
| 02 | [Banco](02-banco.md) | Drizzle + PostgreSQL/PGlite, migrations, `/health` e `/ready` |
| 03 | [Contratos HTTP](03-contratos-api.md) | Envelope de resposta e erros em Problem Details (RFC 9457) |
| 04 | [ERP fake](04-erp-fake.md) | Contrato `ErpService` + `FakeErpService` (produto genérico: `category` + `attributes`) |
| 05 | [Convenção de testes](05-convencao-testes.md) | Unidade em `src/**/*.spec.ts`, integração em `test/<área>/*.test.ts` |
| 06 | [Catálogo](06-catalogo.md) | Módulo `inventory` (tabela de estoque + seed); `GET /products` juntando ERP e estoque |
| 07 | [Produto completo](07-produto-completo.md) | `sku`, `description`, `brand`, `images`, `compareAtPriceCents`; `color` em `attributes` |
| 08 | [Cache em memória](08-cache-memoria.md) | Contrato `Cache` + `MemoryCache`; cache-aside com TTL |
| 09 | [Cache resiliente](09-cache-resiliente.md) | Stale-while-revalidate, single-flight, fallback quando o ERP falha |
| 10 | [Checkout](10-checkout-reserva.md) | `POST /checkout` → `202`; reserva atômica; trava de preço (`409 PRICE_CHANGED`) |
| 11 | [Idempotência](11-idempotencia.md) | `Idempotency-Key` no checkout |
| 12 | [Cache Redis](12-cache-redis.md) | `RedisCache implements Cache` com timeout próprio, injetado quando há `REDIS_URL` |
| 13 | [Status do pedido](13-status-pedido.md) | `GET /orders/{orderId}/status` |
| 14 | [Outbox](14-outbox.md) | Evento gravado na mesma transação do pedido |
| 15 | [Fila e worker](15-fila-worker.md) | Contrato `Queue` + queue em memória; worker consome o outbox |
| 16 | [Faturamento](16-faturamento.md) | Worker fatura no ERP, no máximo uma chamada por pedido (`orderId` como referência externa) |
| 17 | [ERP instável](17-erp-instavel.md) | Simulação de lentidão e falhas no `FakeErpService`, controlada por rota de devtools |
| 18 | [Retry e DLQ](18-retry-dlq.md) | Backoff com jitter, máximo de attempts, DLQ persistida |
| 19 | [Reconciliação](19-reconciliacao.md) | Timeout vira `RECONCILING`; job confirma no ERP |
| 20 | [Observabilidade](20-observabilidade.md) | Métricas e traces com OpenTelemetry |
| 21 | [Operação](21-operacao.md) | Rotas de devtools para reprocessar a DLQ e resolver pedidos sem desfecho; alertas sugeridos no README |
| 22 | [RabbitMQ](22-rabbitmq.md) | Implementação real de `Queue` e worker em entrypoint próprio |
| 23 | Atualização do cache (opcional) | Worker busca no ERP os produtos alterados (`updated_at`) e atualiza o cache; TTL longo |
| 24 | [Stack de observabilidade](24-stack-observabilidade.md) | Grafana com Prometheus, Loki e Tempo no lugar do Jaeger; dashboard e alertas versionados |
| NN | [EventBus interno](NN-eventbus.md) | Só se algum módulo do core precisar de evento interno |

**Se o tempo apertar:** o passo 23 sai primeiro; depois, 21 e 22 podem ser encurtados, porque só trocam
implementação ou documentam.

## Decisões de base

1. **Rotas públicas:** só três (`GET /products`, `POST /checkout`, `GET /orders/{orderId}/status`).
   Cenários de dev e operação ficam em `/devtools`.
2. **Cache e estoque:** o estoque vem do banco (consulta barata) e fica fora do cache; o cache guarda só
   o catálogo e o preço vindos do ERP.
3. **Preço:** o checkout lê do ERP e trava com `409 PRICE_CHANGED`; o worker do passo 23 (opcional)
   atualiza o cache por `updated_at`; copiar o catálogo para o PostgreSQL da loja fica só documentado
   como evolução.
4. **ERP HTTP real:** fora do roteiro; o ERP é sempre o fake, atrás do contrato `ErpService`.
