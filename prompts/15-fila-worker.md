# 15 - Fila e Worker: do outbox ao consumidor

## Objetivo
Levar o evento `order.placed`, gravado no outbox pelo checkout (passo 14), até um consumidor assíncrono:
um **relay** lê os eventos pendentes e os publica numa **fila**, e um **worker** consome cada mensagem. A
entrega é *at-least-once*: o mesmo evento pode chegar mais de uma vez e o consumidor precisa tolerar isso.
Neste passo o worker só recebe, valida e confere o pedido; o faturamento no ERP entra no passo 16.

**Pré-requisitos:** passo 14 (`outbox_events`, `OrderPlacedEventSchema` com `version`, `correlation_id`).

## Escopo
- Contrato `Queue` com uma implementação em memória, o relay do outbox e o consumidor de `order.placed`,
  ligados no `server.ts`.
- Fica de fora:
  - faturamento no ERP (16);
  - retry com backoff, máximo de tentativas e DLQ (18);
  - reconciliação (19);
  - métricas e traces (20);
  - RabbitMQ (22);
  - worker em processo separado: com a fila em memória, ele roda no mesmo processo da API. O processo
    próprio chega com o RabbitMQ, e o README documenta a simplificação.

## Requisitos

### 1. Contrato `Queue` e fila em memória (`src/infra/queue/`)
Segue o desenho das outras dependências (`ErpService`, `Cache`): contrato, implementação simples que
funciona de verdade, injeção pelo composition root.

```ts
export type QueueMessage = {
  id: string;            // o eventId: o consumidor deduplica por ele
  type: string;          // ex.: 'order.placed'
  payload: unknown;      // validado pelo consumidor com o schema do evento
  correlationId: string;
};
export type MessageHandler = (message: QueueMessage) => Promise<void>;

export interface Queue {
  publish(message: QueueMessage): Promise<void>;
  /** Um consumidor por fila; a mensagem é confirmada quando o handler resolve. */
  consume(handler: MessageHandler): void;
  /** Para de aceitar mensagens e espera o consumidor processar as que já estão na fila. */
  close(): Promise<void>;
}
```
- `MemoryQueue implements Queue`, um adaptador fino sobre a lib **`fastq`** (`pnpm add fastq` neste
  passo). Por que `fastq`: ela já entrega em ordem, uma por vez, com pausa e espera de esvaziamento, então
  não reescrevemos uma fila à mão. O contrato continua nosso, e quem usa a fila não conhece a lib.
  - entrega na ordem de publicação, uma mensagem por vez (prefetch 1), fora da pilha de quem publicou;
  - mensagem publicada antes do `consume` fica guardada até haver consumidor;
  - `publish` depois do `close` lança erro.
- **Handler que falha:** log `queue.handler_failed` (`error`, com `messageId`, `type` e o erro), e a
  mensagem é descartada. É provisório e vai documentado: o retry com backoff e a DLQ entram no passo 18. A
  fila segue para a próxima mensagem.
- Perde as mensagens se o processo cair. É aceitável porque o outbox continua sendo a fonte: evento
  publicado e perdido na memória fica como simplificação no README, e a garantia completa vem com o
  RabbitMQ (22).

- **Fora do `/ready`:** o checkout não depende da fila, porque grava no outbox. Com a fila fora, os
  eventos só se acumulam como pendentes. A fila em memória não cai sem o processo cair junto, então não
  há o que checar. Com o RabbitMQ (22) entra um check informativo (`ok`/`degraded`, sempre `200`), como o
  do Redis. Eventos pendentes e a idade do mais antigo são métrica e alerta (20 e 21), não readiness.

### 2. Relay do outbox (`src/infra/database/outbox-relay.ts`)
Fica em `infra/database` porque usa Drizzle (fronteira do lint).
- `OutboxRelay` com `runOnce()` (um ciclo, usado nos testes) e `start()` / `stop()` (laço com intervalo
  `OUTBOX_POLL_INTERVAL_MS`, padrão 500 ms; `stop` espera o ciclo em andamento).
- **Um ciclo**, numa transação:
  1. seleciona até `OUTBOX_BATCH_SIZE` eventos (padrão 50) com `published_at is null`, em ordem de
     `created_at`, com `FOR UPDATE SKIP LOCKED`;
  2. publica cada um na fila;
  3. marca `published_at = now()`.
- **`SKIP LOCKED`:** dois relays rodando ao mesmo tempo (duas réplicas da API) nunca pegam o mesmo
  evento: cada um pula as linhas travadas pelo outro.
- **Publicar antes de marcar:** se o processo cair entre a publicação e o commit, o evento volta a ser
  publicado no ciclo seguinte. Duplicata é esperada (*at-least-once*); perda não.
- **Falha ao publicar:** rollback do ciclo, nada é marcado, log `outbox.publish_failed` (`error`), e o
  próximo ciclo tenta de novo. Não há laço de retry dentro do ciclo.
- **Timeout:** cada `publish` tem timeout (`withTimeout`, `OUTBOX_PUBLISH_TIMEOUT_MS`, padrão 2000 ms),
  porque a fila real é I/O de rede.
- **Logs:** `outbox.published` (`info`, com `count`) quando o ciclo publica algo; ciclo vazio não loga.

### 3. Consumidor de `order.placed` (`src/modules/orders/`)
- Caso de uso `HandleOrderPlacedUseCase`, que recebe a `QueueMessage`.
- **Payload inválido para o `OrderPlacedEventSchema`** (inclui `version` desconhecida): log
  `order_event.invalid` (`error`, com `messageId`) e a mensagem é descartada. Repetir não conserta um
  payload inválido; no passo 18 ela vai para a DLQ.
- **Pedido inexistente:** log `order_event.order_not_found` (`error`) e descarta.
- **Pedido fora de `PENDING`:** já foi processado. Log `order_event.duplicate` (`info`) e nada mais. É a
  idempotência do consumidor pelo status do pedido, que passa a valer de verdade quando o 16 mudar o
  status.
- **Pedido `PENDING`:** log `order_event.received` (`info`, com `orderId` e `eventId`). O faturamento
  entra aqui no passo 16.
- **Contexto dos logs:** o processamento roda num contexto com o `correlationId` da mensagem, para que
  todos os logs do worker carreguem o mesmo `correlationId` da requisição de checkout. Usa o
  `runWithRequestContext` que já existe, com o `eventId` no papel de `requestId`.
- O caso de uso depende de `Pick<OrderRepository, 'findById'>`. A rota não muda.

### 4. Montagem (`src/composition/`, `server.ts`, `config.ts`)
Segue o composition root atual: `composition/` instancia, `server.ts` só faz boot e shutdown, e `app.ts`
só monta o HTTP.
- `composition/infra.ts`: o `Infra` ganha `queue` (`MemoryQueue`), registrada nos recursos para fechar
  **antes** do banco e do cache.
- `composition/use-cases.ts`: cria o `HandleOrderPlacedUseCase` com o mesmo `DrizzleOrderRepository`.
- `composition/worker.ts` (novo): `startWorker({ infra, useCases, config, logger })` registra o
  consumidor (`queue.consume`), cria e inicia o `OutboxRelay` e devolve `stop()`.
- `server.ts`: chama `startWorker` depois que o servidor sobe.
- **Shutdown, nesta ordem:**
  1. `worker.stop()`, que para o relay;
  2. fecha o servidor HTTP;
  3. `infra.close()`, que fecha a fila (esperando a mensagem em processamento), depois o cache e o banco.
- **Config, validada com zod como as demais:** `OUTBOX_POLL_INTERVAL_MS`, `OUTBOX_BATCH_SIZE` e
  `OUTBOX_PUBLISH_TIMEOUT_MS`, também no `.env.example`.
- **Arquivos em comum** (`server.ts`, `config.ts`, `.env.example`, `composition/`): combinar com a outra
  sessão antes de commitar.

## Testes
Seguem a skill `.claude/skills/testing/SKILL.md`: escritos comentados primeiro e revisados antes da
implementação.

**Unidade** (`memory-queue.spec.ts`):
- `publish` depois do `close` lança erro.
- Handler que falha loga `queue.handler_failed` e a fila entrega a mensagem seguinte.
- `close` espera a mensagem em processamento e as que já estão na fila (sem consumidor, não espera).
- Mensagem publicada antes do `consume` é entregue quando o consumidor chega.
- Entrega na ordem de publicação, uma por vez: duas mensagens nunca ficam no handler ao mesmo tempo.

**Unidade** (`handle-order-placed.use-case.spec.ts`):
- Payload inválido e `version` desconhecida → `order_event.invalid`, sem consultar o repositório.
- Pedido inexistente → `order_event.order_not_found`.
- Pedido já fora de `PENDING` → `order_event.duplicate`.
- Pedido `PENDING` → `order_event.received`, com o `correlationId` da mensagem nos logs.

**Integração** (`test/outbox/outbox-relay.test.ts`, PGlite):
- Fila que falha ao publicar → nada é marcado e o evento segue pendente para o próximo ciclo.
- Evento já publicado não é publicado de novo.
- Mais pendentes que o lote → um ciclo publica só o lote, em ordem de `created_at`, e o seguinte publica o
  resto.
- Caminho feliz: checkout gera evento, `runOnce` publica, `published_at` fica preenchido e a mensagem
  publicada tem `id = eventId`, `type`, `payload` e `correlationId` do evento.

**Concorrência** (PGlite e PostgreSQL, como o `checkout-concurrency.test.ts`):
- Dois relays rodando `runOnce` ao mesmo tempo sobre 20 eventos pendentes → cada evento publicado
  exatamente uma vez (`SKIP LOCKED`). Só o PostgreSQL prova isso; no PGlite o teste prova a regra.

**Ponta a ponta** (`test/orders/order-placed-flow.test.ts`, PGlite): checkout, depois `runOnce` com a
`MemoryQueue` e o consumidor registrado → `order_event.received` com o `orderId` do `202` e o mesmo
`correlationId` do header da resposta.

## Restrições
- **NÃO** faturar no ERP nem mudar o status do pedido neste passo.
- **NÃO** fazer retry dentro do ciclo do relay nem dentro do consumidor (o retry entra no passo 18).
- **NÃO** publicar na fila de dentro da transação do checkout: quem publica é só o relay.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, também com `TEST_DATABASE_URL`.
2. README, seção "Fila e worker":
   - o caminho checkout → outbox → relay → fila → worker;
   - *at-least-once* e por que o consumidor precisa ser idempotente;
   - `SKIP LOCKED` para várias réplicas;
   - simplificações: fila em memória, worker no mesmo processo e mensagem descartada na falha até o 18.
3. Com `make dev`, um checkout gera nos logs `outbox.published` e `order_event.received` com o mesmo
   `correlationId` da resposta, e o evento fica com `published_at` preenchido.
