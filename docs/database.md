# Banco de dados da loja

Modelagem do banco **próprio da loja**, que fica entre a vitrine/checkout e o ERP. O ERP continua dono
de cadastro, preço, estoque físico e faturamento; este banco guarda o que a loja precisa decidir
sozinha e rápido: **o que pode ser vendido agora** e **em que pé está cada pedido**.

No desafio, o banco roda em memória (`src/db/`), espelhando estas tabelas e invariantes. Este documento
descreve o modelo de produção e como a versão em memória o reproduz.

## Escolha do banco

**MySQL 8 (InnoDB).**

| Critério | Por que serve |
|---|---|
| Operação | O time já opera MySQL (o ERP usa). Backup, monitoramento e runbooks são reaproveitados no datacenter próprio |
| Concorrência | `UPDATE ... WHERE` condicional com lock de linha, `affected rows` confiável, `SELECT ... FOR UPDATE SKIP LOCKED` (desde 8.0) para o outbox |
| Integridade | `CHECK` constraints (8.0.16+), colunas geradas e FKs: o banco protege invariantes mesmo se o código errar |
| Migração futura | Funciona igual em RDS/Aurora MySQL, se a infra sair do datacenter |

PostgreSQL seria igualmente adequado (índice parcial e `RETURNING` ajudariam no outbox). A decisão é
operacional, não técnica. **Não usamos o MySQL do ERP:** além de não podermos alterá-lo, a loja não pode
disputar recursos com o faturamento e o contábil.

## Visão geral

```mermaid
erDiagram
  products ||--|| stock : "tem"
  products ||--o{ order_items : "vendido em"
  orders ||--|{ order_items : "contém"
  orders ||--|{ stock_reservations : "reserva"
  products ||--o{ stock_reservations : "reservado em"
  orders ||--o{ order_status_history : "registra"
  orders ||--o| idempotency_keys : "criado por"
  orders ||--o{ outbox_events : "publica"

  products {
    varchar id PK
    varchar sku UK
    varchar name
    int price_cents
    bigint erp_version
  }
  stock {
    varchar product_id PK
    int on_hand
    int reserved
    int available "gerada"
    bigint erp_stock_version
  }
  orders {
    binary id PK "UUIDv7"
    varchar customer_id
    enum status
    int total_cents
    int version
  }
  order_items {
    binary order_id PK
    smallint line PK
    varchar product_id
    int quantity
    int unit_price_cents
  }
  stock_reservations {
    binary order_id PK
    varchar product_id PK
    int quantity
    enum status
  }
  order_status_history {
    bigint id PK
    binary order_id
    enum from_status
    enum to_status
  }
  idempotency_keys {
    varchar customer_id PK
    varchar idempotency_key PK
    char request_hash
    binary order_id
  }
  outbox_events {
    bigint id PK
    varchar event_type
    json payload
    datetime published_at
  }
```

| Tabela | Papel | Fonte da verdade |
|---|---|---|
| `products` | réplica de leitura do cadastro e preço do ERP | ERP (via CDC) |
| `stock` | estoque vendável: físico do ERP menos reservas da loja | físico: ERP; reservas: loja |
| `stock_reservations` | uma linha por item de pedido que segura estoque | loja |
| `orders`, `order_items` | pedidos e itens com preço congelado | loja (até o faturamento) |
| `order_status_history` | trilha de auditoria de cada transição | loja |
| `idempotency_keys` | deduplicação de `POST /checkout` | loja |
| `outbox_events` | eventos a publicar na fila, gravados na mesma transação | loja |

## Estoque: o modelo que impede overselling

### Por que não basta um campo `available`

O modelo ingênuo `UPDATE stock SET available = available - :q WHERE available >= :q` resolve a corrida
entre dois checkouts, mas quebra na sincronização com o ERP:

1. a loja reserva 1 unidade (estoque 10 → 9) e o pedido é faturado no ERP;
2. o ERP baixa o físico de 10 para 9 e o CDC entrega "on_hand = 9";
3. a loja sobrescreve `available = 9`, mas a reserva de outro pedido, ainda não faturado, sumiu da conta.

Reserva e estoque físico mudam por motivos diferentes e em sistemas diferentes. Por isso ficam em colunas separadas.

### Modelo

```
available = on_hand - reserved          (coluna gerada)

on_hand   = estoque físico segundo o ERP (só o sync com o ERP altera)
reserved  = soma das reservas em RESERVED ou INVOICED (só a loja altera)
```

Ciclo de vida de uma reserva:

```mermaid
stateDiagram-v2
  [*] --> RESERVED: checkout aceito
  RESERVED --> INVOICED: ERP faturou o pedido
  RESERVED --> RELEASED: ERP recusou / reconciliação sem fatura
  INVOICED --> SETTLED: sync do ERP já reflete a baixa
  RELEASED --> [*]
  SETTLED --> [*]
```

O estado `INVOICED` fecha a janela de overselling. Depois do faturamento, a unidade continua contada em
`reserved` até chegar um snapshot do ERP que já inclui a baixa. Só então ela sai de `reserved`, no mesmo
instante em que `on_hand` diminui. Em nenhum momento a unidade é contada duas vezes nem deixa de ser contada.

| Evento | `on_hand` | `reserved` | Reserva |
|---|---|---|---|
| Checkout aceito | = | `+q` | `RESERVED` |
| ERP recusou / reconciliação sem fatura | = | `-q` | `RELEASED` |
| ERP faturou | = | = | `INVOICED` (`invoiced_at` gravado) |
| Sync do ERP com `snapshot_at >= invoiced_at` | valor do ERP | `-q` | `SETTLED` |

### Contenção em produto muito vendido

Todos os checkouts de um produto disputam a mesma linha de `stock`. Cada transação segura o lock
por poucos milissegundos (sem I/O externo dentro dela), o que suporta centenas de reservas por segundo
por produto. Se um lançamento passar disso:

| Opção | Ganho | Custo |
|---|---|---|
| **Sharding da linha** (`stock_buckets`: N linhas por produto, reserva em um bucket aleatório com saldo) | multiplica a vazão por N | saldo fragmentado: um bucket pode zerar com estoque em outro; soma para exibir |
| **Contador no Redis** (Lua `DECRBY` condicional) na frente, banco como registro | vazão muito alta | dois lugares para reconciliar; perda do Redis exige reconstrução a partir do banco |
| **Fila por produto** (serializa reservas) | sem contenção de lock | latência maior no checkout |

Começamos com a linha única e medimos `innodb_row_lock_waits` e o p99 do checkout por produto.
Sharding é a primeira evolução, se for necessária.

## DDL

```sql
-- Réplica do cadastro do ERP. Só o consumidor de CDC escreve aqui.
CREATE TABLE products (
  id              VARCHAR(36)   NOT NULL,
  sku             VARCHAR(64)   NOT NULL,
  name            VARCHAR(255)  NOT NULL,
  description     TEXT          NULL,
  price_cents     INT UNSIGNED  NOT NULL,
  currency        CHAR(3)       NOT NULL DEFAULT 'BRL',
  active          BOOLEAN       NOT NULL DEFAULT TRUE,
  erp_version     BIGINT        NOT NULL,           -- aumenta a cada alteração no ERP; descarta evento fora de ordem
  erp_updated_at  DATETIME(3)   NOT NULL,
  synced_at       DATETIME(3)   NOT NULL,           -- quando a loja aplicou; mede atraso do CDC
  PRIMARY KEY (id),
  UNIQUE KEY uk_products_sku (sku)
);

CREATE TABLE stock (
  product_id         VARCHAR(36)  NOT NULL,
  on_hand            INT          NOT NULL,
  reserved           INT          NOT NULL DEFAULT 0,
  available          INT AS (on_hand - reserved) STORED,
  erp_stock_version  BIGINT       NOT NULL,
  erp_snapshot_at    DATETIME(3)  NOT NULL,          -- instante do ERP que o on_hand representa
  updated_at         DATETIME(3)  NOT NULL,
  PRIMARY KEY (product_id),
  CONSTRAINT fk_stock_product FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT ck_stock_reserved_non_negative CHECK (reserved >= 0)
  -- Sem CHECK (available >= 0) de propósito: um ajuste de inventário no ERP (perda, avaria) pode deixar o
  -- físico abaixo do reservado, e o sync precisa gravar a realidade em vez de falhar. A loja nunca cria
  -- negativo: o WHERE da reserva garante isso. Ver "Sync de estoque vindo do ERP".
);

CREATE TABLE orders (
  id                 BINARY(16)    NOT NULL,          -- UUIDv7: ordenado no tempo, bom para índice clusterizado
  customer_id        VARCHAR(36)   NOT NULL,
  status             ENUM('PENDING','PROCESSING','CONFIRMED','FAILED','RECONCILING') NOT NULL,
  total_cents        INT UNSIGNED  NOT NULL,
  currency           CHAR(3)       NOT NULL DEFAULT 'BRL',
  billing_attempts   SMALLINT      NOT NULL DEFAULT 0,
  erp_invoice_id     VARCHAR(64)   NULL,
  failure_reason     VARCHAR(255)  NULL,
  correlation_id     VARCHAR(64)   NULL,
  version            INT           NOT NULL DEFAULT 0, -- compare-and-set das transições
  created_at         DATETIME(3)   NOT NULL,
  updated_at         DATETIME(3)   NOT NULL,
  status_changed_at  DATETIME(3)   NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_orders_erp_invoice (erp_invoice_id),            -- uma fatura nunca vira dois pedidos
  KEY ix_orders_status_changed (status, status_changed_at),     -- reconciliador: "parados há mais de X"
  KEY ix_orders_customer_created (customer_id, created_at)
);

CREATE TABLE order_items (
  order_id          BINARY(16)    NOT NULL,
  line              SMALLINT      NOT NULL,
  product_id        VARCHAR(36)   NOT NULL,
  quantity          INT UNSIGNED  NOT NULL,
  unit_price_cents  INT UNSIGNED  NOT NULL,   -- preço congelado, lido da fonte (sem cache)
  product_version   BIGINT        NOT NULL,   -- versão do produto usada; auditoria de divergência de preço
  PRIMARY KEY (order_id, line),
  CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES orders (id),
  CONSTRAINT ck_items_quantity CHECK (quantity > 0)
);

CREATE TABLE stock_reservations (
  order_id     BINARY(16)   NOT NULL,
  product_id   VARCHAR(36)  NOT NULL,
  quantity     INT UNSIGNED NOT NULL,
  status       ENUM('RESERVED','INVOICED','SETTLED','RELEASED') NOT NULL,
  invoiced_at  DATETIME(3)  NULL,
  created_at   DATETIME(3)  NOT NULL,
  updated_at   DATETIME(3)  NOT NULL,
  PRIMARY KEY (order_id, product_id),          -- itens repetidos do mesmo produto são somados
  KEY ix_reservations_product_status (product_id, status, invoiced_at),  -- settle no sync do ERP
  CONSTRAINT fk_reservations_order FOREIGN KEY (order_id) REFERENCES orders (id)
);

CREATE TABLE order_status_history (
  id              BIGINT AUTO_INCREMENT NOT NULL,
  order_id        BINARY(16)   NOT NULL,
  from_status     ENUM('PENDING','PROCESSING','CONFIRMED','FAILED','RECONCILING') NULL,
  to_status       ENUM('PENDING','PROCESSING','CONFIRMED','FAILED','RECONCILING') NOT NULL,
  reason          VARCHAR(255) NULL,           -- ex.: ERP_TIMEOUT, ERP_REJECTED:CUSTOMER_BLOCKED
  actor           ENUM('api','billing-worker','reconciler','ops') NOT NULL,
  correlation_id  VARCHAR(64)  NULL,
  trace_id        CHAR(32)     NULL,           -- liga a transição ao trace no Datadog
  created_at      DATETIME(3)  NOT NULL,
  PRIMARY KEY (id),
  KEY ix_history_order (order_id, id)
);

CREATE TABLE idempotency_keys (
  customer_id      VARCHAR(36)  NOT NULL,
  idempotency_key  VARCHAR(128) NOT NULL,
  request_hash     CHAR(64)     NOT NULL,      -- SHA-256 do corpo canônico; mesma chave + corpo diferente = 422
  order_id         BINARY(16)   NOT NULL,
  created_at       DATETIME(3)  NOT NULL,
  expires_at       DATETIME(3)  NOT NULL,      -- 24h; depois disso a chave pode ser reutilizada
  PRIMARY KEY (customer_id, idempotency_key),  -- escopo por cliente: chave de um não colide com a de outro
  KEY ix_idempotency_expires (expires_at)
);

CREATE TABLE outbox_events (
  id              BIGINT AUTO_INCREMENT NOT NULL,  -- ordem de publicação
  event_id        BINARY(16)   NOT NULL,           -- UUIDv7; vira o messageId (dedupe no consumidor)
  aggregate_type  VARCHAR(32)  NOT NULL,           -- 'order'
  aggregate_id    BINARY(16)   NOT NULL,
  event_type      VARCHAR(64)  NOT NULL,           -- 'order.placed'
  payload         JSON         NOT NULL,
  headers         JSON         NOT NULL,           -- traceparent, correlationId
  created_at      DATETIME(3)  NOT NULL,
  published_at    DATETIME(3)  NULL,
  publish_attempts SMALLINT    NOT NULL DEFAULT 0,
  last_error      VARCHAR(255) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_outbox_event (event_id),
  KEY ix_outbox_pending (published_at, id)         -- relay: WHERE published_at IS NULL ORDER BY id
);
```

**Tipos e convenções**
- Dinheiro em centavos (`INT UNSIGNED`), nunca `DECIMAL` em float nem `FLOAT`.
- Datas em `DATETIME(3)` sempre em UTC (o pool de conexão fixa `time_zone = '+00:00'`).
- IDs de pedido em UUIDv7 `BINARY(16)`: gerados na aplicação (o id existe antes do insert, o que é útil
  para logs e idempotência) e ordenados no tempo (sem fragmentar o índice clusterizado do InnoDB como UUIDv4 faria).
- `ENUM` para status: valida no banco e ocupa 1 byte. Adicionar valor é `ALTER` barato no fim da lista.
- FKs apenas dentro do banco da loja. Nada aponta para o ERP.

## Operações críticas

Todas rodam em **READ COMMITTED**. A correção vem dos updates condicionais e dos locks de linha que eles
pegam, não do nível de isolamento. Isso evita os gap locks do REPEATABLE READ, que aumentariam a contenção.

### 1. Checkout (uma transação)

```sql
START TRANSACTION;

-- (a) idempotência: lock na chave (ou na ausência dela) para serializar o duplo clique
SELECT request_hash, order_id FROM idempotency_keys
 WHERE customer_id = :customer AND idempotency_key = :key FOR UPDATE;
-- existe e hash igual   → ROLLBACK e devolve o pedido original (replay)
-- existe e hash difere  → ROLLBACK e 422 IDEMPOTENCY_KEY_REUSED

-- (b) reserva: um UPDATE por produto, em ordem crescente de product_id (evita deadlock entre carrinhos)
UPDATE stock SET reserved = reserved + :q, updated_at = :now
 WHERE product_id = :p AND on_hand - reserved >= :q;
-- affected rows = 0 em qualquer item → ROLLBACK e 409 OUT_OF_STOCK (tudo ou nada)

-- (c) pedido, itens, reservas, histórico, chave e evento
INSERT INTO orders (...) VALUES (... 'PENDING' ...);
INSERT INTO order_items (...) VALUES (...), (...);
INSERT INTO stock_reservations (order_id, product_id, quantity, status, ...) VALUES (... 'RESERVED' ...);
INSERT INTO order_status_history (order_id, from_status, to_status, actor, ...) VALUES (:id, NULL, 'PENDING', 'api', ...);
INSERT INTO idempotency_keys (...) VALUES (...);
INSERT INTO outbox_events (event_type, payload, headers, ...) VALUES ('order.placed', ..., JSON_OBJECT('traceparent', :tp, ...), ...);

COMMIT;
```

- Duas requisições com a mesma chave ao mesmo tempo: a segunda espera o lock do `INSERT`/`SELECT FOR UPDATE`
  na PK de `idempotency_keys` e depois vê a primeira (replay). Se as duas passarem pelo `SELECT` sem achar
  nada, a PK faz o segundo `INSERT` falhar com duplicate key; o serviço trata como replay.
- Preços são lidos **antes** da transação, direto da fonte (sem cache), e gravados em `order_items`.
- Nenhuma chamada ao ERP acontece dentro da transação.

### 2. Transição de status (compare-and-set)

```sql
UPDATE orders
   SET status = :to, version = version + 1, updated_at = :now, status_changed_at = :now,
       billing_attempts = billing_attempts + :inc, erp_invoice_id = COALESCE(:invoice, erp_invoice_id),
       failure_reason = :reason
 WHERE id = :id AND status IN (:allowed_from) AND version = :expected_version;
-- affected rows = 0 → outro worker já mudou o pedido: recarrega e decide (normalmente, ack sem efeito)
INSERT INTO order_status_history (...) VALUES (...);   -- mesma transação
```

### 3. Faturado (CONFIRMED)

```sql
START TRANSACTION;
UPDATE orders SET status = 'CONFIRMED', erp_invoice_id = :inv, ... WHERE id = :id AND status IN ('PROCESSING','RECONCILING') AND version = :v;
UPDATE stock_reservations SET status = 'INVOICED', invoiced_at = :issued_at, updated_at = :now
 WHERE order_id = :id AND status = 'RESERVED';
INSERT INTO order_status_history (...);
COMMIT;
-- reserved NÃO muda aqui: a unidade continua segura até o sync do ERP refletir a baixa
```

### 4. Recusado ou reconciliado sem fatura (FAILED)

```sql
START TRANSACTION;
UPDATE orders SET status = 'FAILED', ... WHERE id = :id AND status IN (...) AND version = :v;
-- para cada reserva RESERVED do pedido (em ordem de product_id):
UPDATE stock_reservations SET status = 'RELEASED', updated_at = :now
 WHERE order_id = :id AND product_id = :p AND status = 'RESERVED';
UPDATE stock SET reserved = reserved - :q, updated_at = :now WHERE product_id = :p;  -- só se a linha acima afetou 1
INSERT INTO order_status_history (...);
COMMIT;
```

A condição `status = 'RESERVED'` torna a liberação idempotente: rodar duas vezes não devolve estoque em dobro.

### 5. Sync de estoque vindo do ERP (CDC)

```sql
START TRANSACTION;
SELECT reserved FROM stock WHERE product_id = :p FOR UPDATE;
-- descarta evento velho ou fora de ordem
UPDATE stock SET on_hand = :erp_on_hand, erp_stock_version = :v, erp_snapshot_at = :snapshot_at, updated_at = :now
 WHERE product_id = :p AND erp_stock_version < :v;
-- reservas faturadas que o snapshot já contempla saem de reserved
SELECT COALESCE(SUM(quantity), 0) INTO @settled FROM stock_reservations
 WHERE product_id = :p AND status = 'INVOICED' AND invoiced_at <= :snapshot_at FOR UPDATE;
UPDATE stock_reservations SET status = 'SETTLED', updated_at = :now
 WHERE product_id = :p AND status = 'INVOICED' AND invoiced_at <= :snapshot_at;
UPDATE stock SET reserved = reserved - @settled WHERE product_id = :p;
COMMIT;
```

Se depois do sync `available` ficar negativo, o ERP reduziu o físico abaixo do que a loja já vendeu (perda,
avaria, venda em outro canal). O sync não trava: grava o valor real, o gauge `inventory_negative_stock_products`
sobe e um alerta pede ao time que decida quais pedidos atender. É o único caminho para estoque negativo, e ele
vem de fora da loja. Novas reservas desse produto falham naturalmente até o saldo voltar a ser positivo.

### 6. Outbox relay

```sql
START TRANSACTION;
SELECT id, event_id, event_type, payload, headers FROM outbox_events
 WHERE published_at IS NULL ORDER BY id LIMIT 100
 FOR UPDATE SKIP LOCKED;            -- várias réplicas do relay sem pegar o mesmo evento
-- publica cada evento no broker
UPDATE outbox_events SET published_at = :now WHERE id IN (...);
COMMIT;
```

Se o processo cair depois de publicar e antes do `COMMIT`, o evento é publicado de novo (at-least-once).
O consumidor deduplica pelo status do pedido, e o ERP por `orderId`.

### 7. Reconciliador

```sql
SELECT id, status, version FROM orders
 WHERE (status = 'RECONCILING')
    OR (status IN ('PENDING','PROCESSING') AND status_changed_at < :now - INTERVAL :stuck SECOND)
 ORDER BY status_changed_at
 LIMIT 200;
```

Usa `ix_orders_status_changed`. Cada pedido é resolvido com as operações 3 ou 4, conforme o ERP tenha ou não a fatura.

## Retenção e limpeza

| Tabela | Retenção | Como |
|---|---|---|
| `idempotency_keys` | 24h após `expires_at` | job horário `DELETE ... WHERE expires_at < NOW() LIMIT 5000` em lotes |
| `outbox_events` | 7 dias após publicado | job diário em lotes; antes disso, útil para reprocessar e investigar |
| `stock_reservations` | `SETTLED`/`RELEASED` por 90 dias | job diário; depois disso o histórico do pedido basta |
| `order_status_history` | junto com o pedido | particionamento por mês (`PARTITION BY RANGE`) quando passar de dezenas de milhões |
| `orders`, `order_items` | conforme exigência fiscal e LGPD | arquivamento frio após o prazo |

## Métricas e verificações vindas do banco

| Sinal | Consulta ou origem | Alerta |
|---|---|---|
| Estoque vendável negativo | `SELECT COUNT(*) FROM stock WHERE available < 0` (gauge `inventory_negative_stock_products`) | > 0 |
| Reservas paradas | `RESERVED` com `created_at` antigo (gauge) | idade > 15 min |
| `INVOICED` sem settle | reservas faturadas não refletidas pelo ERP | idade > 1h (CDC parado) |
| Outbox atrasado | `MIN(created_at) WHERE published_at IS NULL` (`outbox_oldest_pending_age_seconds`) | > 60 s |
| Divergência com o ERP | job compara `on_hand` com o físico do ERP | qualquer diferença persistente |
| Contenção | `innodb_row_lock_waits`, `innodb_row_lock_time_avg`, deadlocks | crescimento sustentado |

## Fora do banco relacional

**Redis (cache):** não é fonte da verdade e pode ser perdido sem perda de dado.

| Chave | Conteúdo | TTL |
|---|---|---|
| `catalog:products:v1` | lista de produtos e preços (envelope com `storedAt`, `freshUntil`, `staleUntil`) | `staleUntil` + jitter |
| `catalog:availability:v1` | mapa `productId → available` | curto (5s + janela stale) |
| `lock:catalog:products:v1` | lock de recarga (`SET NX PX`) contra stampede entre réplicas | 5s |

O sufixo `v1` permite mudar o formato do valor sem ler lixo durante um deploy: a versão nova grava em `v2`.

**Mensagem `order.placed` (fila):**

```json
{
  "messageId": "0193a6c2-...",
  "type": "order.placed",
  "occurredAt": "2026-12-03T18:00:00.000Z",
  "headers": { "traceparent": "00-...-...-01", "correlationId": "..." },
  "payload": { "orderId": "0193a6c2-...", "customerId": "c-123", "totalCents": 8990 }
}
```

A mensagem leva só a referência e o necessário para roteamento. O worker relê o pedido do banco: evita
agir sobre dado velho quando a mensagem é reentregue depois de uma mudança de status.

## Versão em memória (desafio)

`src/db/memory-db.ts` reproduz o modelo:

| Produção | Memória |
|---|---|
| Tabelas | `Map`s com as mesmas colunas |
| Transação | função síncrona executada sem `await` no meio (o event loop não intercala código síncrono) |
| `UPDATE ... WHERE` condicional / `affected rows` | verificação e escrita no mesmo bloco síncrono, retornando se aplicou |
| `CHECK` constraints e condições do `WHERE` | asserções e retornos explícitos (e testes que os exercitam) |
| `FOR UPDATE SKIP LOCKED` | desnecessário: um único relay por processo |
| CDC de estoque do ERP | simplificado: o `FakeErp` não altera estoque físico, então `INVOICED` vira `SETTLED` no próprio faturamento |

O SQL de cada operação fica comentado acima do método equivalente, para que a troca por MySQL seja uma
tradução direta.

## Decisões em aberto

- **Escopo da `Idempotency-Key` por cliente** pressupõe `customerId` autenticado. Sem autenticação (desafio),
  o `customerId` vem no corpo; em produção, vem do token.
