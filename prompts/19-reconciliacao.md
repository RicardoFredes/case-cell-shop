# 19 - Reconciliação: pedido incerto tem desfecho

## Objetivo
Hoje, um pedido em `RECONCILING` (timeout ou erro técnico do ERP, passo 16) fica parado para sempre, com o
estoque reservado. O mesmo acontece com um pedido `PENDING` com claim (`invoicing_started_at`) e sem
desfecho: o processo caiu durante a chamada ao ERP, ou a gravação do desfecho falhou e o retry do passo 18
encontrou o claim. Nenhum caminho chama o ERP de novo para esses pedidos, porque o ERP não deduplica: uma
segunda chamada pode emitir uma segunda nota.

Este passo cria um **job de reconciliação** que, para cada pedido incerto, **pergunta ao ERP se a nota do
pedido existe antes de decidir**: se existe, o pedido vai a `INVOICED` com o id da nota; se não existe,
fatura de novo; se o ERP não responder, nada muda e o pedido volta no próximo ciclo. Consultar antes de
faturar é o que torna a segunda chamada segura.

**Pré-requisitos:**
- passo 16: claim em `orders.invoicing_started_at`, `markReconciling`, `markFailed` com devolução do estoque
  e `ErpInvoiceRejectedError` (`src/infra/erp/errors.ts`);
- passo 17: `UnstableErpService` e cenários em `src/infra/erp/erp-fault-scenarios.ts`;
- passo 18: worker que nunca resolve `RECONCILING` nem pedido com claim;
- `backoffDelayMs` em `src/shared/async/backoff.ts` e `withTimeout` em `src/shared/async/with-timeout.ts`.

## Escopo
- Consulta de nota por pedido no contrato `ErpService` e no `FakeErpService`.
- Use case de reconciliação, job periódico no worker e o estado de tentativas no pedido.
- Rota de devtools para rodar um ciclo na hora.
- Modo manual no ERP simulado: a chamada fica presa até alguém escolher o desfecho por uma rota de devtools.
- Fica de fora:
  - reprocessar mensagens da DLQ e resolver pedido à mão (passo 21, operação);
  - métricas e alertas de pedidos em reconciliação (passo 20, observabilidade);
  - separar o worker num entrypoint próprio (passo 22, RabbitMQ).

## Decisão por pedido

| Situação no ciclo | Tratamento |
|---|---|
| ERP tem nota para o `orderId` | `INVOICED` com o `invoiceId` encontrado. O ERP não é chamado para faturar |
| ERP não tem nota | Fatura de novo, com claim novo: nota emitida → `INVOICED`; rejeição → `FAILED` e estoque devolvido |
| Consulta ou nova fatura com timeout ou erro técnico | Continua como está; próxima tentativa com backoff. Nunca `FAILED` por timeout |
| Tentativas esgotadas e a última consulta confirmou que não há nota | `FAILED` e estoque devolvido (`reconciliation_exhausted`) |
| Tentativas esgotadas sem confirmação do ERP | Continua `RECONCILING`, fora do job, com log `error` para operação (passo 21) |

**Janela de acomodação:** um pedido só entra no ciclo quando o último claim (`invoicing_started_at`) tem
mais de `RECONCILIATION_SETTLE_MS`. O timeout corta a espera do nosso lado, mas o ERP pode terminar a
chamada depois; consultar cedo demais não acharia a nota e faturaria duas vezes. A janela reduz esse
risco, não o elimina: o README documenta.

## Requisitos

### 1. Consulta da nota no ERP (`src/infra/erp/`)
- `ErpService` ganha
  `findInvoiceByOrderId(orderId: string, options?: ErpCallOptions): Promise<ErpInvoice | null>`:
  leitura no ERP pela referência externa (`orderId`) que o `createInvoice` envia. `null` quando não há nota.
  Com mais de uma nota para o mesmo pedido, devolve a primeira emitida.
- `FakeErpService`: procura nas notas emitidas (`issuedInvoices`).
- `UnstableErpService`: `findInvoiceByOrderId` entra em `ERP_OPERATIONS`, então os cenários e o filtro
  `operations` valem para ela. Cenário novo `lookup-down` (falha 100% só em `findInvoiceByOrderId`).
- Timeout: `ERP_LOOKUP_TIMEOUT_MS` (padrão 1500). A nova fatura usa o `ERP_INVOICE_TIMEOUT_MS` do passo 16.

### 2. Estado da reconciliação (`orders`)
- Colunas novas, em migration nova:
  - `reconciliation_attempts integer not null default 0`;
  - `next_reconciliation_at timestamptz` (null: elegível assim que passar a janela).
- `OrderRepository` ganha (nomes indicativos; transições continuam condicionais e devolvem `boolean`):
  - `claimForReconciliation({ settleMs, leaseMs, limit, maxAttempts, ignoreSchedule? })`: seleciona pedidos
    `RECONCILING`, ou `PENDING` com claim, com `invoicing_started_at <= now() - settleMs` (sem claim, como o
    `RECONCILING` forçado em devtools, conta o `created_at`), `next_reconciliation_at` nulo ou vencido e
    tentativas abaixo do limite, com `FOR UPDATE SKIP LOCKED`, e empurra `next_reconciliation_at` para
    `now() + leaseMs` na mesma transação. `ignoreSchedule` dispensa a janela e o agendamento (devtools). Devolve os pedidos com itens, total e moeda, para
    refaturar sem outra leitura. Duas réplicas nunca pegam o mesmo pedido.
  - `renewReconciliationLease(orderId, leaseToken, leaseMs)`: o lease do claim vale para o batch inteiro,
    mas o ciclo trata um pedido por vez e pode durar mais que ele. Antes de cada pedido, o ciclo renova o
    lease só se ele ainda for o que o claim gravou (`leaseToken`); se outro ciclo já assumiu o pedido,
    pula sem chamar o ERP (log `reconciliation.lease_lost`, `debug`).
  - `reclaimInvoicing(orderId)`: renova `invoicing_started_at = now()` antes de faturar de novo, commitado
    antes da chamada, como o claim do 16.
  - `resolveInvoiced(orderId, invoiceId)` e `resolveFailed(orderId, reason)`: de `RECONCILING` ou
    `PENDING` com claim para o status final; `resolveFailed` devolve o estoque na mesma transação.
  - `scheduleReconciliation(orderId, { attempts, delayMs, reason })`: registra a tentativa, o motivo em
    `status_reason` e `next_reconciliation_at = now() + delayMs`, no relógio do banco (o mesmo da janela);
    um `PENDING` com claim passa a `RECONCILING` aqui.
- As transições do worker (`markInvoiced`, `markReconciling`, `markFailed`) não mudam.

### 3. `ReconcileOrdersUseCase` (`src/modules/orders/use-cases/reconcile-orders.use-case.ts`)
- `{ orders, erp, logger, lookupTimeoutMs, invoiceTimeoutMs, settleMs, batchSize, maxAttempts, retry, random? }`
  pelo construtor; `retry` é `{ baseMs, maxMs }` para o `backoffDelayMs`.
- `runOnce(): Promise<ReconciliationSummary>`, com `{ invoiced, reinvoiced, failed, retried, exhausted }`.
  Cada pedido é tratado isoladamente: a falha de um não interrompe o ciclo.
- Segue a tabela "Decisão por pedido". O `delayMs` da próxima tentativa é `max(settleMs, backoffDelayMs(attempt))`.
- Logs, cada um com `orderId` e `attempt`:
  - `order.reconciled` (`info`, com `outcome`: `found_invoice`, `reinvoiced` ou `failed`);
  - `reconciliation.attempt_failed` (`warn`, com `stage`: `lookup` ou `invoice`, e `reason`);
  - `order.reconciliation_exhausted` (`error`): pedido fora do job, precisa de operação;
  - `reconciliation.cycle` (`debug`, com o resumo) só quando o ciclo tratou algum pedido.

### 4. Job periódico (`src/shared/async/periodic-task.ts` e `src/composition/worker.ts`)
- `PeriodicTask({ name, intervalMs, run, logger })` com `start()` e `stop()`: roda `run`, espera o
  intervalo, repete; `stop()` interrompe a espera e aguarda o ciclo em andamento. Erro de um ciclo é logado
  (`periodic_task.failed`, `error`) e não derruba o loop.
- `startWorker` sobe a reconciliação ao lado do relay, e o `stop()` para os dois. O relay não muda.

### 5. Rota de devtools (`src/modules/orders/http/`)
- `POST /devtools/reconciliation/run`: roda um ciclo na hora, ignorando a janela de acomodação e o
  `next_reconciliation_at`, e responde `200` com o `ReconciliationSummary` no envelope `{ data }`.
  Serve ao teste manual sem esperar o intervalo. Registrada no bloco `if (devtools)` do `app.ts`, tag
  `devtools`.

### 6. Modo manual do ERP (`src/infra/erp/`)
Com taxas aleatórias, o caso mais perigoso da reconciliação (o ERP termina a chamada **depois** do nosso
timeout) não se reproduz quando se quer. No modo manual, a chamada fica presa no ERP simulado e o desfecho
é escolhido à mão, antes ou depois do timeout de quem chamou. Os cenários do passo 17 continuam: latência
e falha aleatória servem à vitrine e ao retry da queue, que não se testam pedido a pedido.

- `ErpFaults` ganha `holdRate`: fração das chamadas que ficam presas. Entra no sorteio do
  `UnstableErpService` como mais uma faixa, depois de `lostResponseRate`; a soma das quatro taxas continua
  no máximo 1 (`ErpFaultsSchema`).
- `ErpHeldCalls` (`src/infra/erp/erp-held-calls.ts`): registro em memória das chamadas presas, uma
  instância por processo, criada ao lado do `ErpFaultSettings` e injetada no `UnstableErpService`. Cada
  chamada tem `id` (UUID), `operation`, `orderId` (quando a operação tem um; `null` nas do catálogo),
  `heldAt` e `callerWaiting` (`false` depois que o `signal` de quem chamou abortou).
- Chamada presa não executa no ERP. Quando o `signal` aborta, quem chamou recebe o erro do timeout, como no
  `hangRate`, mas a chamada **continua presa**: o ERP ainda está processando.
- Desfecho, escolhido pela rota:

  | `outcome` | No ERP | Quem chamou ainda espera | Quem chamou já desistiu |
  |---|---|---|---|
  | `answer` | Executa a chamada no `inner` (o `createInvoice` emite a nota) | Recebe o resultado | Ninguém recebe: nota emitida depois do timeout |
  | `reject` | Nada emitido. Só para `createInvoice` | `ErpInvoiceRejectedError` | Ninguém recebe |
  | `fail` | Nada executado | `ErpUnavailableError` | Ninguém recebe |

- Cenário novo `manual-invoicing` (`holdRate: 1`, só `createInvoice`) em `erp-fault-scenarios.ts`.
- `DELETE /devtools/erp/faults` não solta as chamadas já presas: param de prender as próximas, e as
  presas esperam um desfecho.
- Rotas, no padrão das rotas de falhas do ERP (`src/infra/erp/http/erp-held-calls.{schema,openapi,routes}.ts`,
  tag `devtools`, registradas no bloco `if (devtools)` do `app.ts` só quando existe `ErpHeldCalls`):
  - `GET /devtools/erp/held-calls`: `200` com as chamadas presas, mais antiga primeiro, em `{ data }`;
  - `POST /devtools/erp/held-calls/{callId}/release` com `{ "outcome": "answer" | "reject" | "fail" }`:
    aplica o desfecho e responde `200` com a chamada e o `outcome`. `404` `ERP_HELD_CALL_NOT_FOUND` para
    id inexistente ou já solto; `409` `ERP_HELD_CALL_INVALID_OUTCOME` para `reject` fora do
    `createInvoice`; `422` `VALIDATION_ERROR` para `outcome` inválido.
- Logs: `erp.call_held` (`info`, com `callId`, `operation` e `orderId`) e `erp.held_call_released`
  (`warn`, com `callId`, `operation`, `orderId`, `outcome` e `callerWaiting`).

### 7. Montagem e config
| Variável | Padrão | O que faz |
|---|---|---|
| `ERP_LOOKUP_TIMEOUT_MS` | `1500` | Prazo da consulta da nota no ERP |
| `RECONCILIATION_INTERVAL_MS` | `10000` | Intervalo entre ciclos |
| `RECONCILIATION_BATCH_SIZE` | `20` | Pedidos por ciclo |
| `RECONCILIATION_SETTLE_MS` | `30000` | Idade mínima do último claim; também é o lease do ciclo |
| `RECONCILIATION_MAX_ATTEMPTS` | `5` | Tentativas antes de sair do job |
| `RECONCILIATION_RETRY_BASE_MS` | `30000` | Base do backoff entre tentativas |
| `RECONCILIATION_RETRY_MAX_MS` | `600000` | Teto do backoff |

- Em `config.ts`, `.env.example` e no composition root.
- README: a seção do fluxo do pedido ganha a reconciliação (tabela de decisão, janela de acomodação e o
  risco residual); a simplificação "Pedido parado até a reconciliação" sai.

## Testes
Seguindo a skill `testing`; relógio e `random` injetados.

**`ReconcileOrdersUseCase`, unit test** (`src/modules/orders/use-cases/reconcile-orders.use-case.spec.ts`):
- Business rules:
  - ERP rejeita a nova fatura: `resolveFailed`;
  - tentativas esgotadas com ausência confirmada: `resolveFailed` com `reconciliation_exhausted`;
  - tentativas esgotadas sem confirmação: nada resolvido, log `order.reconciliation_exhausted`.
- Dependency failures:
  - consulta com timeout: nada é resolvido, `createInvoice` não é chamado, tentativa agendada com backoff;
  - nova fatura com timeout: continua `RECONCILING`, tentativa agendada, nunca `FAILED`;
  - um pedido com erro não impede o próximo do lote.
- Happy path:
  - ERP tem a nota: `resolveInvoiced` com o id encontrado e `createInvoice` não é chamado;
  - ERP não tem a nota: `reclaimInvoicing` antes de `createInvoice`, depois `resolveInvoiced`.

**`PeriodicTask`, unit test** (`src/shared/async/periodic-task.spec.ts`), com fake timers:
- ciclo com erro é logado e o próximo roda;
- `stop()` aguarda o ciclo em andamento e não agenda outro.

**Repository, integration test** (`test/orders/reconciliation.repository.test.ts`):
- não pega pedido dentro da janela, `PENDING` sem claim nem pedido final;
- `resolveFailed` devolve o estoque uma vez só.
- Concorrência real, em PostgreSQL (`describe.runIf(process.env.TEST_DATABASE_URL)`, banco próprio por teste com
  `createPostgresTestDatabase` de `test/helpers/database.ts`): dois
  `claimForReconciliation` simultâneos nunca devolvem o mesmo pedido.

**Fluxo, integration test** (`test/orders/reconciliation-flow.test.ts`), com `FakeErpService` dentro do
`UnstableErpService` e a rota de devtools:
- `invoice-lost-response` leva o pedido a `RECONCILING`; `POST /devtools/reconciliation/run` leva a
  `INVOICED` com a nota que já existia, e o fake tem **uma** nota para o pedido;
- `invoice-down` leva a `RECONCILING`; `DELETE` dos cenários e o ciclo levam a `INVOICED` com uma nota.

**ERP:** `findInvoiceByOrderId` no `fake-erp.service.spec.ts` (sem nota → `null`; duas notas → a primeira).

**Modo manual, unit test** (`src/infra/erp/unstable-erp.service.spec.ts` e `src/infra/erp/erp-held-calls.spec.ts`):
- Invalid input: soltar id inexistente ou já solto falha; `reject` fora do `createInvoice` falha.
- Business rules:
  - chamada presa não chama o `inner` até ser solta;
  - `signal` abortado: quem chamou recebe o erro do timeout e a chamada continua listada com
    `callerWaiting: false`;
  - `answer` depois do abort chama o `inner` uma vez (a nota é emitida) e não resolve ninguém.
- Happy path: `answer`, `reject` e `fail` com quem chamou esperando entregam o resultado,
  `ErpInvoiceRejectedError` e `ErpUnavailableError`.

**Rotas do modo manual, integration test** (`test/erp/erp-held-calls.test.ts`):
- `404` `ERP_HELD_CALL_NOT_FOUND`, `409` `ERP_HELD_CALL_INVALID_OUTCOME` e `422` para `outcome` inválido;
- com `manual-invoicing`, um `createInvoice` aparece no `GET` com o `orderId` e sai da lista depois do `release`.

**Fluxo com o modo manual** (`test/orders/reconciliation-flow.test.ts`):
- `manual-invoicing`: o worker estoura o timeout e o pedido vai a `RECONCILING`; `release` com `answer`
  emite a nota depois do timeout; o ciclo leva a `INVOICED` com essa nota (`found_invoice`) e o fake tem
  **uma** nota para o pedido.

## Restrições
- **NÃO** chamar `createInvoice` sem consultar a nota no mesmo ciclo e sem claim commitado: é o que
  impede a nota duplicada.
- **NÃO** levar a `FAILED` por timeout ou erro: só com rejeição do ERP ou ausência confirmada depois de
  esgotar as tentativas.
- **NÃO** mudar o `HandleOrderPlacedUseCase` nem as transições do worker.
- **NÃO** fazer retry em loop dentro de um ciclo: a próxima tentativa é sempre no ciclo seguinte.
- **NÃO** registrar `/devtools/reconciliation/run` nem `/devtools/erp/held-calls` em produção.
- **NÃO** remover nem trocar os cenários do passo 17 pelo modo manual: cobrem latência e falha aleatória.
- **NÃO** mudar o contrato do `ErpService` por causa do modo manual: a chamada presa é só uma resposta
  que demora.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. Com o cenário `invoice-lost-response`, um checkout chega a `RECONCILING`; `DELETE /devtools/erp/faults`
   e `POST /devtools/reconciliation/run` levam o status a `INVOICED`, com log `order.reconciled`
   `outcome: found_invoice`, sem nova nota.
3. Com `invoice-down`, o mesmo roteiro termina com `outcome: reinvoiced`.
4. Com `lookup-down`, o ciclo loga `reconciliation.attempt_failed` `stage: lookup` e o pedido continua
   `RECONCILING`.
5. Sem a rota, o job resolve sozinho depois de `RECONCILIATION_SETTLE_MS` (com o valor reduzido no `.env`).
6. Com `manual-invoicing`, um checkout deixa um `createInvoice` em `GET /devtools/erp/held-calls`. Depois
   do timeout (`RECONCILING`), `release` com `answer` loga `erp.held_call_released` `callerWaiting: false`,
   e `POST /devtools/reconciliation/run` leva a `INVOICED` com `outcome: found_invoice`.
7. Com `manual-invoicing` e `ERP_INVOICE_TIMEOUT_MS` alto no `.env` (ex.: `60000`), `release` com
   `reject` antes do timeout leva o pedido a `FAILED` e devolve o estoque.
