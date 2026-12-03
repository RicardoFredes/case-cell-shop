# Arquitetura

Como o serviço funciona, onde cada coisa mora e quais garantias ele oferece.
Padrões de escrita de código estão em `coding-standards.md`; modelagem do banco em `database.md`.

## Contexto

A loja virtual consultava o ERP de forma síncrona a cada acesso. Com milhões de acessos isso gerou três problemas:

| # | Problema | Resposta deste serviço |
|---|---|---|
| 01 | Vitrine lenta | Cache com TTL curto para disponibilidade, invalidação por evento e proteção contra stampede |
| 02 | Overselling | Reserva atômica de estoque no banco da loja (update condicional), na mesma transação do pedido |
| 03 | Faturamento lento ou instável no ERP | Checkout assíncrono (`202`), outbox, fila com retry e DLQ, worker idempotente e reconciliação |

O ERP continua sendo a fonte da verdade de cadastro, preço e faturamento. A loja passa a ter um
banco próprio com a **disponibilidade vendável** (estoque menos reservas) e com os pedidos.

## Visão geral

```mermaid
flowchart LR
  client([Loja / App]) -->|HTTP| api

  subgraph svc[case-cell-shop]
    api[API Hono]
    cache[(Cache<br/>memória ou Redis)]
    db[(Banco da loja<br/>estoque, pedidos,<br/>idempotência, outbox)]
    relay[Outbox relay]
    queue[[Fila<br/>billing + DLQ]]
    worker[Billing worker]
    recon[Reconciliador]
  end

  erp[(ERP central<br/>simulado)]

  api --> cache
  cache -. miss .-> erp
  api -->|transação| db
  relay -->|lê pendentes| db
  relay --> queue
  queue --> worker
  worker -->|createInvoice<br/>timeout| erp
  worker --> db
  recon -->|findInvoiceByOrderId| erp
  recon --> db
  erp -. eventos de alteração<br/>CDC simulado .-> cache
```

## Organização do código

**Módulos por domínio, sem camadas formais.** O serviço é pequeno (3 endpoints, 1 worker, 1 job), e
separá-lo em `domain/application/infrastructure` só espalharia cada fluxo por vários arquivos sem
ganho real. Cada módulo contém a rota, o serviço com a regra de negócio e o que mais for exclusivo dele.

```
src/
  server.ts          # entrypoint: sobe API, outbox relay, worker e reconciliador
  app.ts             # único ponto de montagem: instancia dependências e registra as rotas no Hono
  config.ts          # leitura de env, tipada, com defaults para rodar localmente
  catalog/           # GET /products: catalog.routes.ts, catalog.service.ts, cache.ts (memória | Redis)
  checkout/          # POST /checkout: checkout.routes.ts, checkout.service.ts (idempotência + reserva + outbox)
  orders/            # GET /orders/{id}/status, máquina de estados do pedido
  billing/           # queue.ts (retry, backoff, DLQ), outbox-relay.ts, billing.worker.ts, reconciler.ts
  db/                # banco da loja em memória: estoque, pedidos, idempotência, outbox (transação simulada)
  erp/               # fake-erp.ts (o "servidor" simulado), erp-client.ts (timeout + classificação de erro)
  observability/     # logger, metrics, tracing, contexto de correlação
  http/              # problem details (RFC 9457), middleware de requestId/correlationId, OpenAPI
  lib/               # pequenos utilitários com nome específico (clock.ts, ids.ts), nunca um utils.ts genérico
test/                # espelha src/; integração via app.request()
```

### Regras de organização

| Onde | Pode | Não pode |
|---|---|---|
| `*.routes.ts` | validar com zod/OpenAPI, chamar o serviço, mapear o resultado para HTTP | regra de negócio, acessar `db` ou ERP diretamente |
| `*.service.ts` | regra de negócio, orquestrar `db`, cache, ERP e fila recebidos por parâmetro | importar Hono, ler `process.env`, instanciar dependência |
| `db/`, `erp/`, `catalog/cache.ts`, `billing/queue.ts` | I/O e persistência, com o SQL ou contrato equivalente documentado | decidir regra de negócio (ex.: status de pedido) |
| `app.ts` | instanciar tudo e injetar | lógica |
| `config.ts` | único lugar que lê `process.env` | qualquer outra coisa |

Dependências são **passadas pelo construtor** (injeção simples), nunca importadas como singleton.
Isso basta para trocar implementação em teste sem camada extra.

### Onde há interface e por quê

Interface só existe quando há **mais de uma implementação real ou uma troca necessária em teste**:

| Interface | Implementações | Motivo |
|---|---|---|
| `CacheStore` | memória, Redis (`REDIS_URL`) | rodar sem infra e ter cache distribuído quando houver mais de uma réplica |
| `ErpGateway` | `FakeErp` (envolto pelo `ErpClient`) | o ERP real é externo; o fake é roteirizável nos testes (latência, timeout, recusa) |
| `MessageQueue` | memória com retry, backoff e DLQ | fazer o papel de SQS/RabbitMQ sem depender de broker |
| `Clock` | relógio do sistema, relógio manual | testar TTL, backoff e reconciliação sem `sleep` |

O banco da loja (`db/`) não tem interface: há uma só implementação (memória). Em produção ele seria
um MySQL/Postgres próprio, e a interface nasceria nessa hora, a partir do uso real.

### Como evoluiria

Com banco próprio, broker real e mais de um time mexendo no serviço, o próximo passo seria
ports & adapters: extrair as interfaces de `db/` e da fila, isolar as regras de cada serviço como casos
de uso e ter um composition root dedicado. Não fazemos isso agora porque o custo de leitura e manutenção
seria maior que o benefício num serviço deste tamanho.

## Fluxos

### GET /products: vitrine com cache

```mermaid
sequenceDiagram
  participant C as Cliente
  participant R as catalog.routes
  participant S as CatalogService
  participant K as Cache
  participant O as Origem (ERP / banco)

  C->>R: GET /products
  R->>S: getProducts()
  S->>K: get("catalog:products") e get("catalog:availability")
  alt fresco
    K-->>S: HIT
  else expirado, dentro da janela stale
    K-->>S: STALE (responde já)
    S-)O: revalida em background (single-flight + lock)
  else ausente
    S->>O: carrega (single-flight: 1 chamada por réplica, lock: 1 por cluster)
    O-->>S: dados
    S->>K: set com TTL + jitter
  end
  alt origem fora do ar e existe cópia antiga
    S-->>R: stale-if-error (marcado)
  end
  R-->>C: 200 + X-Cache + idade dos dados
```

- **Catálogo (nome, preço):** TTL de 60s como rede de segurança. A invalidação real vem do evento de alteração do ERP.
- **Disponibilidade:** TTL de 5s. É só uma dica para a vitrine: a decisão final é a reserva no checkout.
  Quando um produto zera, a chave é invalidada na hora.
- A resposta expõe a idade dos dados para que o front possa sinalizar a informação.

### POST /checkout: aceite síncrono, faturamento assíncrono

```mermaid
sequenceDiagram
  participant C as Cliente
  participant R as checkout.routes
  participant S as CheckoutService
  participant P as Fonte de preço
  participant DB as Banco da loja

  C->>R: POST /checkout (Idempotency-Key)
  R->>S: placeOrder(cmd)
  S->>P: preços vigentes (sem cache)
  S->>DB: BEGIN
  Note over DB: 1. chave de idempotência já existe? replay<br/>2. UPDATE stock SET reserved = reserved + q<br/>   WHERE product_id = ? AND on_hand - reserved >= q<br/>   (todos os itens, em ordem de product_id)<br/>3. INSERT order (PENDING), itens, reservas<br/>4. INSERT idempotency_key<br/>5. INSERT outbox (order.placed + traceparent)
  S->>DB: COMMIT
  R-->>C: 202 {orderId, status: PENDING} + Location
```

Estoque insuficiente gera `409 OUT_OF_STOCK` sem criar pedido. A mesma chave com o mesmo corpo
devolve o pedido original (`Idempotent-Replayed: true`); com corpo diferente, `422`.

### Faturamento: outbox, fila, worker e ERP

```mermaid
sequenceDiagram
  participant R as Outbox relay
  participant Q as Fila
  participant W as Billing worker
  participant E as ERP
  participant DB as Banco da loja

  R->>DB: eventos não publicados
  R->>Q: publish(order.placed)
  R->>DB: marca publicado (falhou aqui? reenvia: at-least-once)
  Q->>W: entrega
  W->>DB: status terminal? ack (dedupe)
  W->>DB: CAS PENDING → PROCESSING
  W->>E: createInvoice(orderId) com timeout
  alt sucesso
    W->>DB: CONFIRMED + reserva INVOICED
  else recusa de negócio
    W->>DB: FAILED + libera reserva
  else timeout / 5xx
    W-->>Q: erro → retry com backoff exponencial + jitter
    Q-->>Q: esgotou tentativas → DLQ
    Q->>W: on dead letter → RECONCILING
  end
```

### Reconciliação

Job periódico. Busca pedidos em `RECONCILING` e pedidos parados em `PENDING`/`PROCESSING` além do
limite, e pergunta ao ERP `findInvoiceByOrderId`:

- fatura existe: `CONFIRMED` e reserva `INVOICED` (o timeout tinha "mentido");
- fatura não existe: `FAILED` e liberação da reserva.

## Máquina de estados do pedido

```mermaid
stateDiagram-v2
  [*] --> PENDING: checkout aceito
  PENDING --> PROCESSING: worker pegou
  PROCESSING --> PROCESSING: retry
  PROCESSING --> CONFIRMED: ERP faturou
  PROCESSING --> FAILED: ERP recusou
  PROCESSING --> RECONCILING: retries esgotados (DLQ)
  PENDING --> RECONCILING: parado demais
  RECONCILING --> CONFIRMED: ERP tinha faturado
  RECONCILING --> FAILED: ERP não tinha faturado
  CONFIRMED --> [*]
  FAILED --> [*]
```

As transições são aplicadas com compare-and-set (`WHERE status = :esperado AND version = :v`), então
dois workers concorrentes nunca aplicam a mesma transição duas vezes.

## Garantias e invariantes

| Invariante | Como é garantida | Como é verificada |
|---|---|---|
| A loja nunca reserva além do disponível | update condicional atômico (`on_hand - reserved >= q`), todos os itens na mesma transação | teste de concorrência + gauge `inventory_negative_stock_products` (alerta se > 0) |
| Unidade faturada não volta a ser vendável antes do ERP baixar o físico | reserva passa por `INVOICED` e só sai de `reserved` no sync do ERP | ver `database.md#estoque-o-modelo-que-impede-overselling` |
| Não existe pedido sem evento nem evento sem pedido | outbox na mesma transação do pedido | gauge `outbox_oldest_pending_age_seconds` |
| Duplo clique ou retry do cliente não duplica pedido | `Idempotency-Key` + hash do corpo, gravados na transação | teste de requisições concorrentes com a mesma chave |
| Uma mensagem duplicada não fatura duas vezes | worker checa o status + ERP idempotente por `orderId` | teste de reentrega |
| Toda reserva termina faturada ou liberada | estados terminais + reconciliação | gauge `orders_in_status{status="RECONCILING"}` e idade dos não terminais |
| Preço do pedido é o vigente | preço lido da fonte (sem cache) e congelado no item | `catalog_price_mismatch_total` |

## Simplificações do desafio

- O banco roda em memória (`src/db/`), espelhando o modelo de `database.md`. A "transação" é uma seção
  crítica síncrona, equivalente a uma transação real porque o event loop do Node não intercala código síncrono.
- Fila em memória: a mensagem se perde se o processo cair. Em produção, um broker durável (SQS + DLQ, RabbitMQ, BullMQ).
- ERP simulado; em produção, a API REST do ERP para faturamento e CDC do binlog do MySQL para alterações de catálogo.
- Sem autenticação, pagamento ou integração real com o ERP, conforme o enunciado.
