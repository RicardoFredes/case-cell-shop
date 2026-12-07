# 22 - RabbitMQ e worker em processo próprio

## Objetivo
Hoje a queue é a `MemoryQueue` (`src/infra/queue/memory-queue.ts`), e o worker sobe dentro da API
(`startWorker` em `src/server.ts`). Isso tem dois problemas:
- **Mensagem perdida:** se o processo cair, perde as mensagens publicadas e ainda não processadas. O
  outbox já as marcou como `published_at`, então o relay não as publica de novo. O mesmo vale para as que
  esperam retry num timer.
- **Sem escalar separado:** API e worker escalam, publicam e reiniciam juntos, e um pico de faturamento
  disputa CPU e conexões de banco com as requests HTTP.

Este passo cria a `RabbitQueue implements Queue`, usada quando há `RABBITMQ_URL`, e um entrypoint só para
o worker. **O contrato `Queue` não muda:** relay, consumer e o reprocesso da DLQ (passo 21, Operação)
continuam iguais. **A mensagem só sai do broker depois do ack**, e o ack só vem depois que o handler
terminou, o retry foi agendado no broker ou a DLQ gravou. Uma queda em qualquer ponto vira reentrega,
nunca perda.

**Pré-requisitos:**
- passo 15: contrato `Queue` (`src/infra/queue/queue.ts`), `OutboxRelay`
  (`src/infra/database/outbox-relay.ts`) e `startWorker` (`src/composition/worker.ts`);
- passo 18: `RetryPolicy`, `backoffDelayMs` (`src/shared/async/backoff.ts`), `NonRetryableMessageError`,
  `DeadLetterStore` e `DrizzleDeadLetterStore`;
- passo 20: `meter` e `tracer` na `MemoryQueue` (`queue.messages`, `queue.message.duration`, span
  `queue.process <type>` continuando o `traceContext`);
- passo 21: `ALERTABLE_LOG_EVENTS` (`src/shared/observability/log-events.ts`) e o reprocesso da DLQ por
  `Queue.publish`;
- `docker-compose.yml`: o serviço `rabbitmq` já existe nos profiles `full` e `queue`.

## Escopo
- Lógica de delivery comum às duas queues (span, métricas, decisão entre retry e DLQ, logs), extraída da
  `MemoryQueue` sem mudar o comportamento dela.
- `RabbitQueue`, com:
  - publish com publisher confirm;
  - consumer com prefetch;
  - retry em wait queues do broker;
  - DLQ no banco, como hoje;
  - parking queue do broker como último recurso.
- Worker em entrypoint próprio (`src/worker.ts`), com HTTP mínimo: health, ready, metrics e os devtools
  do ERP.
- Seleção pela config: sem `RABBITMQ_URL`, tudo como hoje (worker dentro da API).
- Compose, Makefile, `.env.example` e README.
- Fica de fora:
  - reprocessar a parking queue pelas rotas do passo 21: ela só recebe o que nem a DLQ do banco aceitou,
    e o README mostra como mover pela UI de management;
  - `queue.depth` na `RabbitQueue`: a profundidade vem do próprio broker (plugin `rabbitmq_prometheus`,
    citado no README);
  - mais de um tipo de handler por fila ou roteamento por tipo de mensagem: o contrato tem um handler
    por queue. Várias réplicas do worker na mesma fila são suportadas (consumers concorrentes);
  - atualizar o cache por um worker (passo 23, Atualização do cache).

## Topologia e garantias

| Peça | Nome | Para quê |
|---|---|---|
| Exchange `topic` durável | `case-cell-shop.events` | Recebe o publish; routing key = `message.type` |
| Quorum queue | `case-cell-shop.worker` | Fila do consumer, ligada com `#`; `x-delivery-limit` (`RABBITMQ_DELIVERY_LIMIT`) e DLX para a parking |
| Wait queues (quorum) | `case-cell-shop.worker.retry.<n>` | Uma por attempt (`n` de 1 a `QUEUE_MAX_ATTEMPTS - 1`), sem consumer. Ao expirar, a mensagem volta à fila principal pelo DLX |
| Exchange de saída | `case-cell-shop.events.dlx` | Destino do DLX da fila principal |
| Parking queue (quorum) | `case-cell-shop.worker.parking` | Último recurso, sem consumer |

| Situação | Tratamento |
|---|---|
| Handler resolve | `ack` |
| Handler falha, com attempts sobrando | Publica na wait queue do attempt, com `expiration` = backoff com jitter e confirm. Depois, `ack` |
| Attempts esgotados ou `NonRetryableMessageError` | Grava no `DeadLetterStore` (banco). Depois, `ack` |
| Nem a DLQ do banco grava | Log `queue.dead_letter_failed`, como hoje. Depois, `nack` sem requeue: a mensagem vai para a parking queue em vez de se perder |
| Publish na wait queue falha ou estoura o timeout | `nack` com requeue: o broker reentrega e o attempt não avança |
| Processo cai com mensagem sem ack | O broker reentrega. O consumer é idempotente (passo 16) |
| Mensagem que derruba o processo toda vez | Passa de `RABBITMQ_DELIVERY_LIMIT` reentregas e o broker a manda para a parking queue |
| Payload que não é JSON | `NonRetryableMessageError`, direto para a DLQ do banco |

- **Uma wait queue por attempt:** o TTL só expira a mensagem que está na cabeça da fila. Numa fila só, uma
  mensagem de 30 s seguraria uma de 1 s atrás dela. Por attempt, o teto de todas é o mesmo
  (`min(QUEUE_RETRY_MAX_MS, base × 2^(n−1))`), então nenhuma espera mais que esse teto.
- **O attempt viaja num header** (`x-attempt`), gravado pela própria queue no republish. Reentrega do
  broker (queda, `nack`) não conta como attempt.
- **Sem plugin de delayed message:** wait queue com TTL é recurso nativo do broker.
- **Dead-lettering at-least-once:** a fila principal e as wait queues declaram
  `x-dead-letter-strategy: at-least-once` e `x-overflow: reject-publish`. No padrão (`at-most-once`), uma
  mensagem que expira ou passa do delivery limit some se o destino não aceitar.
- **Várias réplicas do worker:** cada uma é um consumer da mesma fila, e o broker entrega cada mensagem a
  uma réplica por vez. Relay e reconciliação já usam `FOR UPDATE SKIP LOCKED`, e o consumer é idempotente,
  então réplicas não faturam duas vezes.

## Requisitos

### 1. Delivery comum (`src/infra/queue/delivery.ts`)
- Extrair da `MemoryQueue` o que vale para qualquer queue:
  - o span `queue.process <type>`, filho do `traceContext`;
  - as métricas `queue.messages` e `queue.message.duration`;
  - a decisão entre retry (com o delay do `backoffDelayMs`) e DLQ (`max_attempts`, `non_retryable`);
  - a gravação no `DeadLetterStore` e os logs `queue.retry_scheduled`, `queue.dead_lettered` e
    `queue.dead_letter_failed`.
- A queue só diz como agendar o retry e como confirmar. A forma (função ou classe) fica a critério da
  implementação, desde que as duas queues a usem.
- A `MemoryQueue` passa a usar essa lógica. Os testes dela continuam passando sem mudar o que verificam.
- O resultado da gravação na DLQ volta para quem chamou: a `RabbitQueue` precisa saber se gravou para
  decidir entre `ack` e `nack`.

### 2. `RabbitQueue` (`src/infra/queue/rabbit-queue.ts`)
- Dependência nova: [`rabbitmq-client`](https://github.com/cody-greene/node-rabbitmq-client). É em
  TypeScript, sem dependências, e já faz reconnect com backoff, publisher confirm e redeclaração da
  topologia ao reconectar. Com o `amqplib`, cada uma dessas peças seria código nosso.
- **Topologia** declarada na conexão, idempotente, conforme a tabela acima. O nome do prefixo
  (`case-cell-shop`) é constante no código.
- **Publish:**
  - mensagem persistente, `contentType` `application/json`;
  - `messageId` = `id` e `correlationId` nas properties;
  - `type` nas properties e `traceContext` no header `x-trace-context`;
  - toda mensagem tem rota: o publisher declara a topologia antes do primeiro publish e a cada reconexão,
    e a fila principal recebe qualquer routing key (`#`). `mandatory` não serviria: com confirm, a
    mensagem sem rota volta por `basic.return`, mas o confirm chega do mesmo jeito;
  - resolve só depois do confirm do broker.

  O timeout continua com quem chama (`OUTBOX_PUBLISH_TIMEOUT_MS` no relay, `OPS_PUBLISH_TIMEOUT_MS` no
  reprocesso).
- **Consume:**
  - um consumer, com `prefetch` e concorrência iguais a `RABBITMQ_PREFETCH`;
  - monta a `QueueMessage` a partir das properties e dos headers;
  - entrega com `{ attempt }` lido de `x-attempt` (1 na primeira vez);
  - aplica a tabela de tratamento.

  O republish na wait queue usa timeout próprio (`RABBITMQ_PUBLISH_TIMEOUT_MS`).
- **Concorrência maior que 1 é segura:** o claim do faturamento (passo 16) e as transições condicionais
  decidem a corrida entre deliveries do mesmo pedido. Ordem de entrega não é garantida, e o consumer não
  depende dela.
- **Close:**
  - cancela o consumer;
  - espera os handlers em andamento;
  - fecha o publisher e a conexão.

  Mensagens em wait queue ficam no broker. Por isso o motivo `shutdown` não se aplica aqui, e o comentário
  do `close` no contrato `Queue` passa a dizer que só a queue em memória manda à DLQ o que esperava retry.
- **Conexão:**
  - timeout de conexão `RABBITMQ_CONNECT_TIMEOUT_MS`;
  - o boot não espera o broker: a lib reconecta sozinha. O relay falha o ciclo e tenta de novo, como
    hoje, e o checkout não depende da queue;
  - logs `queue.connected` (`info`) e `queue.connection_lost` (`error`, com o erro).
- `connected()` para o readiness do worker.

### 3. Seleção e composição (`src/composition/infra.ts`)
- Com `RABBITMQ_URL`, `RabbitQueue`; sem ela, `MemoryQueue`. Log `queue.selected` com o `driver`, como o
  `cache.selected`.
- O `Infra` expõe o driver da queue, para o boot decidir onde o worker roda.
- `createInfra` ganha a opção de não aplicar as migrations: só a API migra, e o worker conta com o banco já
  migrado.

### 4. Readiness da API
- Com `RabbitQueue`, o `/ready` da API ganha o check `queue`, informativo como o do Redis (passo 15):
  `ok` ou `degraded` com o `driver`, sempre `200`. Com a `MemoryQueue`, nada muda: ela não cai sem o
  processo.

### 5. Entrypoints
- **`src/server.ts` (API):** chama `startWorker` só com a `MemoryQueue`. Com RabbitMQ, a API só publica:
  o reprocesso da DLQ (passo 21) usa a `RabbitQueue`, e relay, consumer e reconciliação rodam no worker.
- **`src/worker.ts` (worker):**
  - **Boot:**
    - exige `RABBITMQ_URL` e `DATABASE_URL`. Sem elas, log `worker.boot_failed` (`fatal`) e `exit 1`,
      porque a `MemoryQueue` e o PGlite em memória não atravessam processos;
    - cria a infra sem migrations e chama `startWorker`.
  - **HTTP mínimo** em `WORKER_PORT` (padrão `3002`):
    - `/health` e `/ready` (banco e conexão com o broker);
    - `/metrics`;
    - fora de produção, os devtools do ERP (`registerErpDevtoolsRoutes`, `registerErpHeldCallsRoutes`),
      porque as falhas do ERP que importam para o faturamento precisam estar no processo que fatura.

    Reusa as rotas que já existem em `src/shared/http/`, sem duplicar handler.
  - **Shutdown** como na API: para o relay e a reconciliação, fecha o HTTP, fecha a queue (espera os
    handlers) e fecha a infra, dentro de `SHUTDOWN_TIMEOUT_MS`.
- **`package.json`:** `worker` (`tsx watch` de `src/worker.ts`) e `start:worker`
  (`node dist/worker.js`).

### 6. Config
| Variável | Padrão | O que faz |
|---|---|---|
| `RABBITMQ_URL` | vazio | `amqp://` ou `amqps://`. Com ela, a queue é RabbitMQ e o worker roda em processo próprio |
| `RABBITMQ_PREFETCH` | `5` | Mensagens sem ack por consumer, e handlers em paralelo |
| `RABBITMQ_CONNECT_TIMEOUT_MS` | `2000` | Prazo de cada tentativa de conexão |
| `RABBITMQ_PUBLISH_TIMEOUT_MS` | `2000` | Prazo do republish na wait queue |
| `RABBITMQ_DELIVERY_LIMIT` | `10` | Reentregas sem ack antes da parking queue |
| `WORKER_PORT` | `3002` | Porta do HTTP mínimo do worker |

`QUEUE_MAX_ATTEMPTS`, `QUEUE_RETRY_BASE_MS` e `QUEUE_RETRY_MAX_MS` valem para as duas queues.

### 7. Docker e Makefile
- `docker-compose.yml`:
  - na `api`, `RABBITMQ_URL: ${RABBITMQ_URL:-}`. Hoje a variável vai fixa, e um `make up` sem broker
    apontaria para um RabbitMQ que não subiu;
  - serviço `worker` na mesma imagem, `command: ["node", "dist/worker.js"]`, profiles `queue` e `full`;
  - `depends_on`: `postgres`, `rabbitmq` healthy e `api` healthy (a API aplica as migrations);
  - healthcheck no `/health` da `WORKER_PORT`;
  - o mesmo bloco `logging` (`driver: json-file`) da `api`, para os logs do worker chegarem ao Loki da
    stack de observabilidade (passo 24);
  - a seção "FUTURE SERVICES" vira "QUEUE";
  - no `rabbitmq`, `hostname` fixo: o broker guarda os dados numa pasta com o nome do nó
    (`rabbit@<hostname>`), e sem ele um container recriado sobe vazio e perde as mensagens duráveis;
  - no `rabbitmq`, os plugins em `rabbitmq/enabled_plugins` (management, prometheus e shovel): o shovel
    é o que faz o "Move messages" da UI, usado para devolver a parking queue à fila principal.
- `Makefile`: `up-queue` (API + worker + PostgreSQL + Redis + RabbitMQ, com o `RABBITMQ_URL` da rede do
  compose) e `rabbitmq` (sobe só o broker, para rodar `pnpm dev` e `pnpm worker` na máquina).
- `observability/prometheus.yaml`: o `/metrics` do worker (`worker:3002`) entra como target do scrape, ao
  lado do da API. Sem isso, as métricas de queue, faturamento e reconciliação somem quando o worker sai
  do processo da API.
- `Dockerfile`: nada muda além do que o build já gera (`dist/worker.js`).

### 8. README
- "Fila e worker":
  - os dois modos (em memória e RabbitMQ) e quando usar cada um;
  - a topologia;
  - a tabela de tratamento;
  - por que uma wait queue por attempt.
- As simplificações "Worker no processo da API" e "Mensagens só em memória" passam a valer só para o modo
  sem `RABBITMQ_URL`.
- Por que a DLQ fica no banco e não numa fila do broker: as rotas do passo 21 consultam, filtram e guardam
  o desfecho de cada mensagem, e ler uma fila é consumir; a mesma DLQ vale nos dois modos.
- Parking queue: o que cai lá e como mover de volta pela UI de management
  (`http://localhost:15672`, "Move messages"). O alerta sugerido vem da profundidade dela, pelo
  `rabbitmq_prometheus`.
- Métricas: `queue_depth` só no modo em memória.
- Seção de comandos com `make up-queue`, `pnpm worker` e a `WORKER_PORT`.

## Testes
Seguindo a skill `testing`.

**Delivery comum, unit test** (`src/infra/queue/delivery.spec.ts`):
- Business rules:
  - `NonRetryableMessageError` vai à DLQ sem retry;
  - attempt igual a `maxAttempts` vai à DLQ com `max_attempts`;
  - attempt abaixo agenda retry com o delay do backoff.
- Dependency failures: falha ao gravar na DLQ loga `queue.dead_letter_failed` e devolve que não gravou.
- Happy path: handler que resolve conta `processed` e não agenda nada.

A `memory-queue.spec.ts` existente continua passando sem mudar o que verifica.

**`RabbitQueue`, integration test** (`test/queue/rabbit-queue.test.ts`):
`describe.runIf(process.env.TEST_RABBITMQ_URL)`, como o `TEST_DATABASE_URL`. Cada teste usa um prefixo
de nomes próprio, para não dividir filas com outro teste.
- Business rules:
  - handler que falha recebe o attempt 2 depois do delay, e a mensagem não volta antes disso;
  - attempts esgotados: a mensagem está no `DeadLetterStore` e a fila principal fica vazia.
- Dependency failures:
  - `DeadLetterStore` que falha: a mensagem vai para a parking queue;
  - handler que nunca dá ack (consumer fechado no meio) é reentregue com o mesmo attempt.
- Edge cases:
  - payload que não é JSON vai à DLQ com `non_retryable`;
  - `close` espera o handler em andamento.
- Happy path:
  - `publish` e `consume` entregam a `QueueMessage` igual à publicada, com `correlationId` e
    `traceContext`, e o handler recebe o attempt 1;
  - duas `RabbitQueue` consumindo a mesma fila dividem 20 mensagens, e cada uma é processada uma vez.

**Boot, integration test** (`test/composition/infra.test.ts`):
- Sem `RABBITMQ_URL`, a queue é a `MemoryQueue` e o log `queue.selected` diz `memory`.
- Com `RABBITMQ_URL` (`runIf`), a queue é a `RabbitQueue`.

**Readiness da API, integration test** (`test/http/ready.test.ts`):
- Com uma queue de driver `rabbitmq` desconectada, o `/ready` responde `200` com `queue` `degraded` e loga
  `readiness.degraded`.
- Com a queue em memória, o `/ready` não traz o check `queue`.

**Fluxo API → RabbitMQ → worker, integration test** (`test/queue/rabbit-worker-flow.test.ts`, `runIf` com
`TEST_RABBITMQ_URL`): checkout pela API, o relay publica e o worker fatura pelo RabbitMQ, e o pedido fica
`INVOICED`. API e worker são duas `RabbitQueue` no mesmo processo, sobre o mesmo PGlite: o que se prova é o
caminho pelo broker, e o entrypoint em si fica para o critério manual.

## Restrições
- **NÃO** mudar o contrato `Queue` além do comentário do `close`: relay, consumer e reprocesso não podem
  perceber a troca.
- **NÃO** dar `ack` antes de o desfecho estar seguro (handler resolvido, retry confirmado no broker ou DLQ
  gravada): `ack` antes é perda em caso de queda.
- **NÃO** usar o plugin de delayed message nem timer em memória para o retry: timer em memória se perde
  com o processo, e o plugin não é recurso nativo.
- **NÃO** renomear os eventos de `ALERTABLE_LOG_EVENTS`: são contrato dos alertas (passo 21).
- **NÃO** aplicar migrations no worker: duas réplicas migrando juntas disputam o banco.
- **NÃO** exigir RabbitMQ em `make dev`, `make up` ou `pnpm test`: o modo em memória continua o padrão.
- **NÃO** deixar o broker derrubar o `/ready` da API: o checkout grava no outbox e não depende da queue.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam. Com `TEST_RABBITMQ_URL` e `TEST_DATABASE_URL`,
   os testes de RabbitMQ também passam.
2. `make up-queue` sobe API, worker e RabbitMQ. A API loga `queue.selected` com `rabbitmq` e não loga
   `worker.started`; o worker loga `worker.started`. O `/ready` da porta `3002` responde `200`.
3. Um checkout chega a `INVOICED`. A mensagem aparece e sai da fila `case-cell-shop.worker` na UI de
   management.
4. Com o worker parado (`docker compose stop worker`), checkouts ficam `PENDING` e os eventos se
   acumulam no outbox, porque o relay roda no worker. Ao subir o worker, todos chegam a `INVOICED`, sem
   perda.
5. `kill -9` no worker durante um handler: a mensagem é reentregue e o pedido termina num desfecho só,
   sem fatura dupla.
6. Com o PostgreSQL parado (`docker compose stop postgres`) logo depois de um checkout, a mensagem passa
   pelas wait queues (`case-cell-shop.worker.retry.<n>` na UI):
   - com o banco de volta antes de acabarem os attempts, o pedido chega a `INVOICED`;
   - com o banco fora até o fim, nem a DLQ do banco grava. Sai o log `queue.dead_letter_failed`, e a
     mensagem está na parking queue em vez de existir só no log.
7. `docker compose --profile queue up -d --scale worker=2` e uma rajada de checkouts: as duas réplicas
   logam `worker.started`, e todos os pedidos chegam a `INVOICED` sem fatura dupla.
