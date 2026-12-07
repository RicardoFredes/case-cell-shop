# 18 - Retry e DLQ: mensagem que falha não se perde

## Objetivo
Hoje, quando o consumer da queue lança erro, a `MemoryQueue` loga `queue.handler_failed` e descarta a
mensagem. Se o banco cair por alguns segundos, os pedidos daquele intervalo ficam `PENDING` para sempre.

Este passo faz a queue fazer **retry com backoff exponencial e jitter** e, esgotados os attempts, guardar a
mensagem numa **DLQ** (dead letter queue) persistida no banco, para que nenhuma mensagem se perca em
silêncio e alguém possa analisar e reprocessar.

O retry fica **na queue**, nunca em loop dentro do consumer nem dentro de uma request HTTP.

**Pré-requisitos:**
- passo 15: `Queue`, `MemoryQueue`, `OutboxRelay` e `HandleOrderPlacedUseCase`;
- passo 16: faturamento com claim antes da chamada ao ERP;
- `backoffDelayMs` em `src/shared/async/backoff.ts` (full jitter).

## Escopo
- Retry policy e DLQ no contrato `Queue` e na `MemoryQueue`.
- Tabela `dead_letter_messages` e o seu repository.
- Erro que vai direto para a DLQ, sem retry, para mensagens que repetir não conserta.
- Ajuste no consumer: separar a falha do ERP da falha ao gravar o resultado.
- Fica de fora:
  - reprocessar mensagens da DLQ (passo 21, operação);
  - resolver pedidos em `RECONCILING` ou com claim sem desfecho (passo 19);
  - métricas e alertas da DLQ (passo 20);
  - retry e DLQ no RabbitMQ (passo 22), que implementa o mesmo contrato.

## O que tem retry e o que não tem
O retry repete o **handler**, não a chamada ao ERP. O claim do passo 16 garante isso: uma nova delivery
encontra o pedido com claim e não chama o ERP de novo.

| Situação | Tratamento |
|---|---|
| Falha de infraestrutura antes do claim (banco fora ao ler o pedido ou fazer o claim) | Retry. Nada foi feito ainda |
| ERP com timeout, erro técnico ou resposta fora do formato | Sem retry: `RECONCILING` (passo 16). Chamar de novo poderia faturar duas vezes |
| ERP rejeita o pedido | Sem retry: `FAILED` (passo 16), resposta definitiva |
| Falha ao gravar o desfecho depois da resposta do ERP | Retry. A nova delivery encontra o claim, não chama o ERP e o pedido fica para a reconciliação (19) |
| Payload inválido, `version` desconhecida, pedido inexistente | Direto para a DLQ, sem retry: repetir não conserta |

> **Observação:** o retry seguro do faturamento não é deste passo. Um pedido em `RECONCILING`, ou
> `PENDING` com claim e sem desfecho, fica parado até a **reconciliação (passo 19)**, que vai ser
> desenvolvida: ela confirma no ERP se a nota existe antes de decidir entre `INVOICED`, faturar de novo ou
> `FAILED`. O worker deste passo nunca resolve esses pedidos.

## Requisitos

### 1. Contrato (`src/infra/queue/`)
```ts
export type DeliveryInfo = { attempt: number }; // 1 na primeira delivery
export type MessageHandler = (message: QueueMessage, delivery: DeliveryInfo) => Promise<void>;
```
- **`NonRetryableMessageError`** (com `reason` e `cause`): o handler lança quando repetir não vai mudar o
  resultado. A queue manda a mensagem direto para a DLQ.
- **`DeadLetterStore`** (`interface`): `save(letter: DeadLetter): Promise<void>`, com
  `DeadLetter = { message: QueueMessage; attempts: number; reason: 'max_attempts' | 'non_retryable' |
  'shutdown'; lastError: string }`.
- **`RetryPolicy`**: `{ maxAttempts, baseDelayMs, maxDelayMs }`. O delay entre attempts é
  `backoffDelayMs(attempt, { baseMs, maxMs })`.
- A documentação do `Queue` passa a dizer: o handler que lança ganha retry com backoff até `maxAttempts`;
  depois disso, ou com `NonRetryableMessageError`, a mensagem vai para a DLQ.

### 2. `MemoryQueue` com retry e DLQ
- Recebe pelo construtor `{ logger, retry: RetryPolicy, deadLetters: DeadLetterStore, random?, setTimer? }`.
  `random` e o scheduler injetados deixam os testes determinísticos.
- **Falha com retry:** log `queue.retry_scheduled` (`warn`, com `messageId`, `type`, `attempt`, `delayMs`
  e o erro) e a mensagem volta para a queue depois do delay, com `attempt + 1`.
  - O delay **não bloqueia** a queue: as outras mensagens seguem sendo entregues enquanto ela aguarda. A
    ordem entre uma mensagem em retry e as demais não é garantida, o que é aceitável porque o consumer é
    idempotente por pedido.
- **Attempts esgotados** (`attempt === maxAttempts`) ou **`NonRetryableMessageError`:**
  `deadLetters.save(...)` e log `queue.dead_lettered` (`error`, com `messageId`, `type`, `attempts`,
  `reason`).
  - Se o `save` falhar, log `queue.dead_letter_failed` (`fatal`, com a mensagem inteira no log, para não
    perdê-la) e a queue segue.
- **`close`:**
  1. para de aceitar `publish`;
  2. espera as mensagens já na queue, como hoje;
  3. as que estão aguardando retry não esperam o delay: vão para a DLQ com `reason: 'shutdown'`, e o
     timer é cancelado. Nenhuma mensagem some no shutdown.

  A queue continua fechando **antes** do banco (o composition root já garante a ordem).
- Sai o log `queue.handler_failed` com descarte.

### 3. DLQ no banco (`src/infra/database/`)
- Tabela `dead_letter_messages`, migration `0006`:

  | Coluna | Tipo | Para quê |
  |---|---|---|
  | `id` | `uuid` PK | Id do registro |
  | `message_id` | `text` | Id da mensagem (o `eventId`) |
  | `type` | `text` | Ex.: `order.placed` |
  | `payload` | `jsonb` | Corpo original, para reprocessar |
  | `correlation_id` | `text` | Liga à request de origem |
  | `attempts` | `integer` | Deliveries feitas |
  | `reason` | `text` | `max_attempts`, `non_retryable` ou `shutdown` |
  | `last_error` | `text` | Mensagem do último erro |
  | `dead_lettered_at` | `timestamptz` | Quando entrou na DLQ |

  - Sem unicidade em `message_id`: a mesma mensagem pode morrer mais de uma vez (delivery repetida pelo
    relay), e cada registro conta.
- `DrizzleDeadLetterStore implements DeadLetterStore`, em `infra/database` (fronteira do lint).
- O `last_error` guarda só `err.message`, não a stack, e é limitado a 1000 caracteres.

### 4. Consumer (`HandleOrderPlacedUseCase`)
- **Payload inválido** e **pedido inexistente:** em vez de logar e retornar, lançam
  `NonRetryableMessageError` (`reason` `invalid_payload` ou `order_not_found`). Os logs
  `order_event.invalid` e `order_event.order_not_found` continuam.
- **Separar a chamada ao ERP da gravação do desfecho:** só o erro de `createInvoice` é classificado
  (rejeição → `FAILED`; timeout ou erro → `RECONCILING`). Uma falha em `markInvoiced`, `markFailed` ou
  `markReconciling` é erro de infraestrutura: log `order.outcome_not_recorded` (`error`, com `orderId`, o
  desfecho e o `invoiceId` quando houver, para não perder a nota emitida) e o erro é relançado para a queue
  fazer retry.
  - A nova delivery encontra o claim, não chama o ERP e loga `order_event.duplicate`. O pedido fica
    `PENDING` com claim até a reconciliação (19), que o README já cita.
- O resto do comportamento do passo 16 não muda.

### 5. Montagem e config
- `composition/infra.ts`: cria o `DrizzleDeadLetterStore` e o passa à `MemoryQueue` com a retry policy da
  config.
- Config, validada com zod e no `.env.example`:
  - `QUEUE_MAX_ATTEMPTS` (padrão 5);
  - `QUEUE_RETRY_BASE_MS` (padrão 1000);
  - `QUEUE_RETRY_MAX_MS` (padrão 30000).

  Com os padrões, os delays ficam até 1 s, 2 s, 4 s e 8 s (com jitter) antes da DLQ, cerca de 15 s no pior
  caso, acima do tempo de um banco reiniciando.

## Testes
Seguem a skill `.claude/skills/testing/SKILL.md`: escritos comentados primeiro e revisados antes da
implementação.

**Unit** (`memory-queue.spec.ts`), com scheduler e `random` injetados:
- Handler que lança `NonRetryableMessageError` → DLQ com `reason: 'non_retryable'` e `attempts: 1`, sem
  retry.
- Handler que sempre falha → `maxAttempts` deliveries, com os delays de `backoffDelayMs`, e depois DLQ com
  `reason: 'max_attempts'` e o último erro.
- `save` da DLQ que falha → log `queue.dead_letter_failed` com a mensagem, e a queue segue.
- `close` com mensagem aguardando retry → DLQ com `reason: 'shutdown'`, sem esperar o delay.
- Mensagem aguardando retry não bloqueia as seguintes.
- Handler que falha uma vez e depois passa → entregue de novo com `attempt: 2`, sem DLQ.
- Os testes do passo 15 continuam valendo (ordem, uma por vez, `close` espera a queue).

**Unit** (`handle-order-placed.use-case.spec.ts`):
- Payload inválido e pedido inexistente → `NonRetryableMessageError`.
- `markInvoiced` falha depois do ERP emitir a nota → `order.outcome_not_recorded` com o `invoiceId`, o erro
  é relançado e `markReconciling` **não** é chamado.
- Falha no claim → o erro é relançado e o ERP não é chamado.

**Integration** (PGlite):
- `DrizzleDeadLetterStore` grava a mensagem com payload, `correlation_id`, attempts, `reason` e erro.
- End-to-end: um evento com payload inválido no outbox → relay → queue → registro em
  `dead_letter_messages` com `reason: 'non_retryable'`.
- End-to-end: um repository que falha nas duas primeiras leituras → o pedido chega a `INVOICED` na terceira
  delivery, com uma chamada só ao ERP.

## Restrições
- **NÃO** fazer retry da chamada ao ERP: o retry repete o handler, e o claim impede a segunda chamada.
- **NÃO** fazer retry dentro do consumer nem dentro de uma request HTTP.
- **NÃO** bloquear a queue durante o delay de um retry.
- **NÃO** descartar mensagem em silêncio: todo caminho termina no handler com sucesso ou na DLQ (ou, se a
  DLQ falhar, num log `fatal` com a mensagem).
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, também com `TEST_DATABASE_URL`.
2. README, seção "Fila e worker":
   - o que tem retry e o que não tem (a tabela acima, resumida);
   - backoff com jitter e por que o jitter;
   - a DLQ no banco, como consultá-la com `make psql` e que o reprocessamento vem depois;
   - a simplificação "falha no worker descarta a mensagem" sai da lista.
3. Com `make dev`, um evento com payload inválido inserido no outbox aparece em `dead_letter_messages`, e
   o log mostra `queue.dead_lettered` com o mesmo `correlationId`.
