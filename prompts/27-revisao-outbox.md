# 27 - Revisão do outbox: claim, limpeza e fonte da verdade do estoque

## Objetivo

Hoje o `OutboxRelay` (`src/infra/database/outbox-relay.ts`) abre uma transação, lê o batch com
`FOR UPDATE SKIP LOCKED`, publica cada evento na queue e só então marca `published_at`. Isso traz três
problemas quando o broker fica lento:

| Problema | Efeito |
|---|---|
| A transação fica aberta durante todos os publishes | Uma conexão do pool presa por até `OUTBOX_BATCH_SIZE × OUTBOX_PUBLISH_TIMEOUT_MS` (100 s com os padrões) |
| O batch é tudo ou nada | Um timeout desfaz a marca dos eventos que a queue já tinha confirmado, e eles são publicados de novo |
| O relay pode não avançar | Com 5% dos publishes em timeout, um batch de 50 fecha em cerca de 8% dos ciclos |

Além disso, a tabela `outbox_events` só cresce: nada apaga os eventos já publicados. E a documentação não
responde, num lugar só, qual é a fonte da verdade do estoque.

**Decisão: o relay passa a fazer claim, publish e marca em passos separados, sem transação em volta do
publish.** É o mesmo padrão de lease que a reconciliação já usa (passo 19), e resolve os três problemas de
uma vez. Um worker de timer apaga os eventos publicados há mais tempo que a retenção.

**Pré-requisitos:** passo 15 (Fila e worker), passo 22 (RabbitMQ e worker em processo próprio) e o padrão de
workers em `src/workers/` montados por `src/composition/worker.ts`.

## Escopo

- Coluna `claimed_at` em `outbox_events`, com migration.
- `OutboxRelay` em três passos curtos: claim, publish fora de transação, marca.
- `OutboxCleanup` e o worker `outbox-cleanup`.
- Documentação: relay e limpeza em `docs/fila-e-worker.md` e `docs/checkout.md`; seção "Fonte da verdade do
  estoque" em `docs/checkout.md`.
- Fica de fora:
  - publish do batch em paralelo (evolução, só se a carga mostrar que a vazão do relay é o gargalo);
  - particionar `outbox_events` por período (desnecessário com a limpeza e o volume esperado);
  - argumentos da queue por policy do broker (o passo 22 já documenta que mudar
    `RABBITMQ_DELIVERY_LIMIT` exige apagar a queue);
  - full sync do catálogo para enxergar produto removido do ERP (evolução do passo 26);
  - liberar a reserva de pedido `PENDING` cuja mensagem foi para a DLQ;
  - mudanças no `README.md`, revisadas em separado.

## Requisitos

### 1. Schema (`src/infra/database/outbox.schema.ts`)

- Nova coluna `claimed_at` (`timestamp with time zone`, nullable): quando um relay pegou o evento para
  publicar.
- O índice parcial `outbox_events_pending_idx` (por `created_at`, onde `published_at is null`) não muda.
- Migration gerada com `pnpm db:generate`, em `db/migrations/`.

### 2. Relay (`src/infra/database/outbox-relay.ts`)

O contrato público não muda: `runOnce(): Promise<number>` (eventos publicados no ciclo), `start()` e
`stop()`. Um ciclo:

| Passo | O que faz | Regra |
|---|---|---|
| Claim | Um único `UPDATE ... RETURNING` grava `claimed_at = now()` em até `batchSize` eventos | Só eventos com `published_at is null` e sem claim válido (`claimed_at is null` ou mais antigo que o lease). A seleção usa `FOR UPDATE SKIP LOCKED`, em ordem de (`created_at`, `id`). O lock dura só o statement |
| Publish | Publica cada evento, em ordem, com `withTimeout` (`publishTimeoutMs`) | **Fora de qualquer transação.** Para no primeiro erro: um broker que falhou um publish custaria um timeout para cada um dos seguintes |
| Marca | Grava `published_at = now()` nos eventos confirmados | Os que sobraram têm `claimed_at` zerado, para o ciclo seguinte tentar de novo sem esperar o lease |

- **Lease do claim:** `(batchSize + 1) × publishTimeoutMs`, calculado no construtor. É maior que o ciclo mais
  lento possível, então um claim só expira quando o relay que o fez caiu. Não é variável de ambiente.
- **At-least-once:** um evento só é marcado depois do confirm. Relay que cai entre o publish e a marca
  deixa o claim expirar, e outro relay publica o evento de novo. Um publish que estourou o timeout pode ter
  chegado ao broker: o evento volta no ciclo seguinte. O consumer já deduplica pelo claim do pedido.
- **Logs:** `outbox.published` (`info`, com `count`) quando publicou algum evento; `outbox.publish_failed`
  (`error`, com `err` e `pending`, os eventos do batch que ficaram para depois) quando um publish falhou. Os
  dois podem sair no mesmo ciclo. Falha do banco em qualquer passo também loga `outbox.publish_failed` e o
  ciclo devolve 0.
- O span `outbox.relay_cycle` continua só nos ciclos que têm evento para publicar.

### 3. Limpeza (`src/infra/database/outbox-cleanup.ts`)

- Classe `OutboxCleanup` com `runOnce(): Promise<number>` (eventos apagados).
- Apaga eventos com `published_at` mais antigo que `retentionDays`, em batches de `batchSize`, até um batch
  vir incompleto.
- **Nunca apaga evento pendente** (`published_at is null`), qualquer que seja a idade.
- Log `outbox.cleaned` (`info`, com `count` e `retentionDays`) só quando apagou algo.

### 4. Worker (`src/workers/outbox-cleanup.worker.ts`)

- `outboxCleanupWorker({ cleanup, intervalMs })`: `WorkerDefinition` de nome `outbox-cleanup`, trigger
  `interval`, exportado em `src/workers/index.ts`.

### 5. Montagem

- `src/composition/worker.ts`: `outboxCleanupWorker` na lista do `startWorker`, com o `OutboxCleanup`.
- `src/config.ts` e `.env.example`:

  | Variável | Padrão | O que é |
  |---|---|---|
  | `OUTBOX_CLEANUP_INTERVAL_MS` | `3600000` | Intervalo entre limpezas |
  | `OUTBOX_RETENTION_DAYS` | `7` | Dias que um evento publicado é mantido |
  | `OUTBOX_CLEANUP_BATCH_SIZE` | `1000` | Linhas por delete |

### 6. Documentação

- `docs/fila-e-worker.md`: os três passos do relay, o lease do claim, a limpeza, a linha do worker novo na
  tabela e a seção "Fila lenta" atualizada (o banco não é afetado, o relay sempre avança).
- `docs/checkout.md`, seção "Outbox": relay com claim e limpeza.
- `docs/checkout.md`, seção "Espelho do ERP": bloco **Fonte da verdade do estoque**. O ERP é a verdade do
  saldo físico e do preço; a loja é a verdade só das reservas. Tabela com o que acontece fora da loja (venda
  física, troca, ajuste manual, mudança de preço, produto removido) e como cada caso chega ao espelho.

## Testes

Seguindo a skill `testing`.

**Relay, integration test** (`test/integration/outbox/outbox-relay.test.ts`):
- Dependency failures:
  - marca os eventos confirmados antes de uma falha e deixa os outros pendentes, sem tentar os seguintes;
  - o ciclo seguinte publica só os eventos que o ciclo com falha deixou;
  - publish que passa do timeout deixa o evento pendente.
- Claim:
  - evento com claim de outro relay dentro do lease não é publicado;
  - evento com claim expirado é publicado;
  - o banco responde a uma query feita durante o publish (no PGlite, de uma conexão só, uma transação aberta
    pelo relay travaria a query).
- Os cenários existentes de borda e caminho feliz continuam valendo.

**Relay sob concorrência, integration test** (`test/integration/outbox/outbox-relay-concurrency.test.ts`):
- sem mudança: dois relays simultâneos publicam cada evento uma vez, também em PostgreSQL com
  `TEST_DATABASE_URL`.

**Limpeza, integration test** (`test/integration/outbox/outbox-cleanup.test.ts`):
- Business rules:
  - nunca apaga evento pendente, mesmo antigo;
  - mantém evento publicado dentro da retenção, sem log.
- Happy path:
  - apaga todos os eventos publicados antes da retenção, em mais de um batch, e loga `outbox.cleaned`.

## Restrições

- **NÃO** publique dentro de transação nem segure lock de linha durante o publish.
- **NÃO** marque `published_at` antes do confirm da queue: perder evento é pior que duplicar.
- **NÃO** mude o contrato `Queue`, o payload do evento nem o consumer: a deduplicação já existe.
- **NÃO** crie índice em `published_at`: a limpeza roda uma vez por hora e a tabela fica pequena com ela.
- **NÃO** apague evento pendente na limpeza.
- **NÃO** renomeie `outbox.published` nem `outbox.publish_failed`.

## Critérios de Conclusão

1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. `TEST_DATABASE_URL=... pnpm test:integration` passa nos testes de `test/integration/outbox/`.
3. Com `make dev`, um `POST /checkout` leva o pedido a `INVOICED`, e
   `select claimed_at, published_at from outbox_events` mostra as duas colunas preenchidas.
4. No log da partida aparece `worker.started` com `worker: "outbox-cleanup"`.
