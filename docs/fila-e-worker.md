# Fila e worker

O evento gravado no outbox chega a um worker assíncrono:

```
POST /checkout ──(mesma transação)──▶ outbox_events ──relay──▶ fila ──▶ pagamento (order.placed)
                                                                              │ autoriza no gateway
                              outbox_events ◀──(mesma transação)── AUTHORIZED + order.paid
                                    └──relay──▶ fila ──▶ faturamento (order.paid) ──▶ ERP
```

- **Dois eventos, uma fila:** `order.placed` leva o pedido ao pagamento, e o `order.paid` que ele grava leva
  ao faturamento. Os dois passam pela mesma queue; o `routeByType` (`src/infra/queue/route-by-type.ts`)
  entrega cada mensagem ao use case do seu `type`. Tipo sem handler vai para a DLQ com
  `queue.unknown_message_type`. Como dividem o prefetch, um ERP lento atrasa também as autorizações
  (limitação registrada no README).

- **Relay** (`OutboxRelay`): a cada `OUTBOX_POLL_INTERVAL_MS` (500 ms) faz três passos curtos:
  1. **Claim:** um `UPDATE` marca `claimed_at` em até `OUTBOX_BATCH_SIZE` (50) eventos pendentes e os
     devolve.
  2. **Publish:** publica cada um na fila, em ordem, com timeout (`OUTBOX_PUBLISH_TIMEOUT_MS`), **fora de
     qualquer transação**: fila lenta não segura conexão do banco.
  3. **Marca:** grava `published_at` nos que a fila confirmou. Se um publish falha, o relay para ali, e os
     que sobraram têm o claim desfeito para o ciclo seguinte tentar de novo.

  Batch cheio emenda no próximo sem esperar, para esvaziar um acúmulo.
- **Várias réplicas:** o claim usa `FOR UPDATE SKIP LOCKED`, então dois relays nunca pegam o mesmo
  evento. O teste com dois relays simultâneos em PostgreSQL publica cada um de 20 eventos exatamente uma vez.
- **At-least-once:** o relay só marca depois do confirm. Se cair entre o publish e a marca, o claim expira
  (o prazo é `(OUTBOX_BATCH_SIZE + 1) × OUTBOX_PUBLISH_TIMEOUT_MS`, cerca de 100 s com os padrões) e outro
  relay publica o evento de novo. Duplicata é esperada; perda não.
- **Limpeza** (`OutboxCleanup`): a cada `OUTBOX_CLEANUP_INTERVAL_MS` (1 h) apaga, em batches de
  `OUTBOX_CLEANUP_BATCH_SIZE` (1000), os eventos publicados há mais de `OUTBOX_RETENTION_DAYS` (7 dias) e
  loga `outbox.cleaned` com a contagem. Evento pendente nunca é apagado, qualquer que seja a idade.
- **Consumidor idempotente:** cada use case valida o evento com o schema versionado e só processa pedido
  `PENDING` (o pagamento, só pedido ainda sem pagamento). Evento repetido é ignorado (`order_event.duplicate`). Os logs do
  worker carregam o `correlationId` da requisição de checkout.
- **Fila:** contrato `Queue`, com duas implementações escolhidas pela config:

  | Modo | Quando | Onde roda o worker |
  |---|---|---|
  | Em memória (`MemoryQueue`, sobre a lib [`fastq`](https://github.com/mcollina/fastq)), sem `RABBITMQ_URL` | `make dev`, `make up-lite`, `make up`, testes | No processo da API |
  | RabbitMQ (`RabbitQueue`), com `RABBITMQ_URL` | `make up-queue`, produção | Em processo próprio (`src/worker.ts`); a API só publica |

  O que é igual nos dois (span, métricas, decisão entre retry e DLQ, logs) fica no `DeliveryProcessor`.
- **Fora da readiness:** o checkout não depende da fila, porque grava no outbox. Com a fila fora, os eventos
  só se acumulam como pendentes até ela voltar. Com RabbitMQ, o `/ready` mostra a conexão (`queue`: `ok` ou
  `degraded`), sempre com `200`, como o cache.
- **Encerramento:** para o relay, fecha o HTTP e esvazia a fila antes de fechar cache e banco.

## Onde fica cada worker

Tudo que roda em background tem um arquivo em `src/workers/`, que só declara o worker: nome, gatilho
(queue ou timer) e o use case do módulo dono da regra. Quem monta é `src/composition/worker.ts`: a lista
dele é o registro, e cada definição vira um `BackgroundWorker`, com o logger passado uma vez só. O que
está na lista é iniciado e parado junto no shutdown.

O `BackgroundWorker` faz os logs operacionais de todos, com o campo `worker`:

| Log | Nível | Quando |
|---|---|---|
| `worker.started` / `worker.stopped` | `info` | Na partida e no shutdown, um por worker |
| `worker.cycle_completed` | `debug` | Ciclo de um worker de timer terminou, com `durationMs` |
| `worker.cycle_overrun` | `warn` | O ciclo demorou mais que o intervalo: os ciclos não se sobrepõem, então o worker está atrasando |
| `worker.cycle_failed` | `error` | O ciclo lançou erro (por exemplo, banco fora); o próximo roda normalmente |

Mensagem que falha no worker de queue não é logada por ele: quem loga o retry e a DLQ é a queue. O que
cada ciclo decidiu (pedido reconciliado, produto sincronizado) é log do use case.

| Worker | Arquivo | Gatilho | Chama |
|---|---|---|---|
| Relay do outbox | `outbox-relay.worker.ts` | Polling (`OUTBOX_POLL_INTERVAL_MS`) | `OutboxRelay` (`src/infra/database/outbox-relay.ts`) |
| Limpeza do outbox | `outbox-cleanup.worker.ts` | Timer (`OUTBOX_CLEANUP_INTERVAL_MS`) | `OutboxCleanup` (`src/infra/database/outbox-cleanup.ts`) |
| Eventos do pedido | `order-events.worker.ts` | Mensagem na queue: `order.placed` e `order.paid` | `AuthorizePaymentUseCase` e `HandleOrderPaidUseCase` (`orders`) |
| Captura do pagamento | `payment-settlement.worker.ts` | Timer (`PAYMENT_SETTLEMENT_INTERVAL_MS`) | `SettlePaymentsUseCase` (`orders`) |
| Reconciliação | `reconciliation.worker.ts` | Timer (`RECONCILIATION_INTERVAL_MS`) | `ReconcileOrdersUseCase` (`orders`) |
| Sync de produtos | `product-sync.worker.ts` | Timer (`PRODUCT_SYNC_INTERVAL_MS`) | `SyncProductsUseCase` (`inventory`) |

Logs do pagamento, todos com `orderId`:

| Log | Nível | Quando |
|---|---|---|
| `payment.authorized` | `info` | Autorização gravada, com `paymentId` |
| `payment.authorize_uncertain` | `warn` | Timeout ou erro do gateway (`reason`); a mensagem volta para a queue |
| `payment.captured` / `payment.cancelled` | `info` | O job fechou o pagamento de um pedido `INVOICED` / `FAILED` |
| `payment.settlement_failed` | `warn` | Captura ou cancelamento falhou (`action`); o próximo ciclo repete |

## RabbitMQ e worker em processo próprio

Com `RABBITMQ_URL`, a mensagem só sai do broker depois do ack, e o ack só vem quando o desfecho está seguro:
o handler terminou, o retry foi confirmado no broker ou a DLQ gravou. Uma queda em qualquer ponto vira
reentrega, nunca perda; o consumer é idempotente, então reentrega não fatura duas vezes.

| Peça | Nome | Para quê |
|---|---|---|
| Exchange `topic` | `case-cell-shop.events` | Recebe o publish; routing key = tipo do evento |
| Quorum queue | `case-cell-shop.worker` | Fila do consumer, ligada com `#`, com limite de reentregas (`RABBITMQ_DELIVERY_LIMIT`) |
| Wait queues | `case-cell-shop.worker.retry.<n>` | Uma por attempt, sem consumer: a mensagem espera o backoff e volta à fila principal |
| Parking queue | `case-cell-shop.worker.parking` | Último recurso, sem consumer: o que nem a DLQ do banco aceitou |

| Situação | Tratamento |
|---|---|
| Handler resolve | `ack` |
| Handler falha, com attempts sobrando | Publica na wait queue do attempt com `expiration` = backoff com jitter, espera o confirm e dá `ack` |
| Attempts esgotados ou `NonRetryableMessageError` | Grava na DLQ do banco e dá `ack` |
| Nem a DLQ do banco grava | Log `queue.dead_letter_failed` e rejeita sem requeue: a mensagem vai para a parking queue |
| A wait queue não confirma | Devolve a mensagem à fila (`queue.retry_failed`); conta para o limite de reentregas |
| Worker cai com mensagem sem ack | O broker reentrega com o mesmo attempt |
| Mensagem que derruba o worker toda vez | Passa de `RABBITMQ_DELIVERY_LIMIT` reentregas e vai para a parking queue |
| Payload que não é JSON | Direto para a DLQ do banco (`non_retryable`) |

- **Uma wait queue por attempt:** o broker só expira a mensagem que está na frente da fila. Numa fila só,
  uma mensagem de 30 s seguraria uma de 1 s atrás dela; por attempt, todas têm o mesmo teto, e nenhuma
  espera mais que ele. Sem plugin de delayed message: TTL e dead-lettering são nativos.
- **Dead-lettering at-least-once:** a fila principal e as wait queues declaram
  `x-dead-letter-strategy: at-least-once` e `x-overflow: reject-publish`. No padrão do broker (at-most-once),
  uma mensagem que expira some se o destino não a aceitar.
- **Toda mensagem tem rota:** o publisher declara a topologia antes do primeiro publish e a cada reconexão,
  e a fila principal recebe qualquer routing key.
- **Por que a DLQ fica no banco, e não numa fila do broker:** as rotas de [Operação](operacao.md#operação) consultam,
  filtram e guardam o desfecho de cada mensagem, e ler uma fila é consumir. A mesma DLQ vale nos dois modos.
- **Parking queue:** para devolver as mensagens à fila principal, use "Move messages" na UI de management
  (`http://localhost:15672`, fila `case-cell-shop.worker.parking`, destino `case-cell-shop.worker`). A
  mensagem volta com o attempt em que parou: se falhar de novo, vai direto para a DLQ do banco.
- **Várias réplicas:** cada worker é um consumer da mesma fila, e o broker entrega cada mensagem a um por
  vez (`WORKER_HOST_PORT=3002-3005 docker compose --profile queue up -d --scale worker=2`; a faixa evita
  que as réplicas disputem a porta 3002 da máquina). Relay e reconciliação já usam
  `FOR UPDATE SKIP LOCKED`.
- **Worker:** `src/worker.ts` exige `RABBITMQ_URL` e `DATABASE_URL` (a fila em memória e o PGlite não
  atravessam processos), não aplica migrations (só a API migra) e não publica os gauges do banco (só a API,
  para não dobrar as séries). Tem HTTP próprio na `WORKER_PORT` (`3002`, publicada na máquina pelo compose): `/health`, `/ready`, `/metrics` e,
  fora de produção, os devtools do ERP. As falhas simuladas do ERP valem para o processo que faz a chamada,
  então os cenários de faturamento se ligam no worker:

  ```bash
  curl -X PUT http://localhost:3002/devtools/erp/faults/scenarios/slow-invoicing
  ```
- **Broker no compose:** `hostname` fixo, porque o RabbitMQ guarda os dados numa pasta com o nome do nó e,
  sem ele, um container recriado sobe vazio. Os plugins ficam em `rabbitmq/enabled_plugins` (management,
  prometheus e shovel). Mudar `RABBITMQ_DELIVERY_LIMIT` muda a declaração da fila: é preciso apagá-la no
  broker antes.
- **Logs:** `queue.selected`, `queue.connected`, `queue.connection_lost`, `queue.retry_failed`,
  `queue.consumer_failed`, além dos de [Retry e DLQ](#retry-e-dlq).

## Faturamento no ERP

O worker fatura cada pedido `PENDING` com `createInvoice`. O ERP é legado e não deduplica: toda chamada
com sucesso emite uma nota nova, mesmo para o mesmo pedido. A garantia fica nesta API: **no máximo uma
chamada ao ERP por pedido**.

- **Reivindicação antes da chamada:** o worker marca `invoicing_started_at` com um `UPDATE` condicional
  (`status = 'PENDING' AND invoicing_started_at IS NULL`), commitado antes de chamar o ERP. Só quem
  reivindica chama; entrega repetida, simultânea ou depois de uma queda encontra a marca e não chama de
  novo. O teste com cinco entregas simultâneas em PostgreSQL faz uma chamada só.
- **Três desfechos**, cada um com uma transição condicional (só muda pedido `PENDING`):

  | Resposta do ERP | Status | Estoque |
  |---|---|---|
  | Nota emitida | `INVOICED` (grava `invoice_id`) | Fica com o pedido |
  | Rejeição na validação (definitiva) | `FAILED` | Volta, na mesma transação, uma vez só |
  | Timeout (`ERP_INVOICE_TIMEOUT_MS`, 3000 ms) ou erro técnico | `RECONCILING` | Continua reservado: a nota pode ter sido emitida |

  Timeout não é falha: nunca leva a `FAILED`. O worker não relança, porque chamar de novo poderia faturar
  duas vezes. Quem resolve o pedido incerto é a reconciliação (abaixo).
- **Tradutor da resposta do ERP:** não conhecemos a implementação do ERP, então a resposta bruta passa por
  `erp-invoice.translator.ts` (validada com zod) antes de sair do adaptador. O banco só grava valores
  nossos: o `invoice_id` validado e um `status_reason` curto (`erp_rejected`, `timeout`, `error`), nunca a
  mensagem do ERP, que vai só para o log. Resposta fora do formato conta como erro técnico.
- **Logs:** `order.invoiced`, `order.invoice_rejected` e `order.invoice_uncertain`, todos com o
  `correlationId` do checkout.

## Reconciliação

Um job do worker, a cada `RECONCILIATION_INTERVAL_MS` (10 s), dá desfecho aos pedidos incertos: os
`RECONCILING` e os `PENDING` com a reivindicação feita e sem resposta (o processo caiu durante a chamada ao
ERP, ou a gravação do desfecho falhou). Como o ERP não deduplica, **o job pergunta ao ERP se a nota do pedido
existe antes de decidir** (`findInvoiceByOrderId`, uma leitura pela referência externa que a fatura envia):

| Situação no ciclo | Tratamento |
|---|---|
| ERP tem nota para o pedido | `INVOICED` com essa nota, sem faturar de novo |
| ERP não tem nota | Fatura de novo, com nova reivindicação commitada antes: nota → `INVOICED`; rejeição → `FAILED` e estoque devolvido |
| Consulta ou nova fatura com timeout ou erro | Nada muda; nova tentativa num ciclo seguinte, com backoff. Nunca `FAILED` por timeout |
| Última tentativa (`RECONCILIATION_MAX_ATTEMPTS`, 5) e o ERP confirma que não há nota | `FAILED` e estoque devolvido (`reconciliation_exhausted`) |
| Última tentativa sem resposta do ERP | Fica `RECONCILING`, fora do job, com o log `order.reconciliation_exhausted` (`error`) para operação |

- **Janela de acomodação** (`RECONCILIATION_SETTLE_MS`, 30 s): o pedido só entra no ciclo quando a última
  chamada ao ERP tem pelo menos essa idade. O timeout corta a espera do nosso lado, mas o ERP pode terminar a
  chamada depois; consultar cedo demais não acharia a nota e faturaria duas vezes. **A janela reduz esse
  risco, não o elimina:** um ERP que emite a nota mais de 30 s depois da chamada ainda gera nota duplicada.
  Fechar de vez exigiria que o ERP deduplicasse pela referência externa.
- **Várias réplicas:** cada ciclo reserva os pedidos com `FOR UPDATE SKIP LOCKED` e empurra o
  `next_reconciliation_at` (lease) na mesma transação, então duas réplicas nunca reconciliam o mesmo pedido.
- **Backoff:** entre tentativas, o maior entre a janela e o backoff com jitter
  (`RECONCILIATION_RETRY_BASE_MS` 30 s, teto `RECONCILIATION_RETRY_MAX_MS` 10 min). O retry é sempre num
  ciclo seguinte, nunca em laço.
- **Logs:** `order.reconciled` (`outcome`: `found_invoice`, `reinvoiced` ou `failed`),
  `reconciliation.attempt_failed` (`stage`: `lookup` ou `invoice`) e `order.reconciliation_exhausted`.

## Sync de produtos

O worker também mantém o espelho de saldo e preço do ERP que o checkout lê. É um job periódico
(`product-sync`, a cada `PRODUCT_SYNC_INTERVAL_MS`, 1 min), com um ciclo já na partida e parado no
shutdown junto do relay e da reconciliação. Cada ciclo lê só o que mudou no ERP desde o último, com
timeout por página e sem retry em loop: uma falha encerra o ciclo e o próximo recomeça do espelho.
O desenho, a tabela e os trade-offs estão em [Espelho do ERP](checkout.md#espelho-do-erp-preço-e-saldo).

| Situação no ciclo | Tratamento |
|---|---|
| ERP sem mudança | Uma leitura vazia; marca o sync com sucesso |
| ERP mudou saldo ou preço | Upsert no espelho; log `products.synced` (`info`) com `applied` e `pages` |
| Saldo do ERP abaixo do reservado | Grava e loga `stock.oversold` (`warn`) com os produtos |
| ERP com erro ou timeout | Log `products.sync_failed` (`warn`); o sync com sucesso não é marcado |
| ERP falhando há mais de `ERP_OUTAGE_TOLERANCE_MS` | Também `products.sync_stalled` (`error`): o checkout está respondendo `503` |

Com RabbitMQ, o sync roda no processo do worker; com a queue em memória, dentro da API.

## Acompanhar e simular no desenvolvimento

Com `make dev`, um checkout aparece `INVOICED` no status em cerca de 1 segundo (duas passagens pelo
relay). O log mostra `outbox.published` (por lote, com `count`), `payment.authorized`, depois
`order_event.received` e `order.invoiced`, esses três com o mesmo `correlationId` da resposta. Até 10 s
depois, o job de captura loga `payment.captured`.

Para acompanhar cada caminho à mão:
1. Suba com `OUTBOX_POLL_INTERVAL_MS=60000 make dev`: o relay demora a publicar e o pedido fica `PENDING`.
2. Force um desfecho com a rota de devtools, que aplica a mesma transição do worker (`FAILED` devolve o
   estoque):

   ```bash
   curl -X PUT localhost:3000/devtools/orders/<orderId>/status \
     -H 'content-type: application/json' -d '{"status":"FAILED"}'
   ```

   Responde `409 ORDER_NOT_PENDING` se o pedido já saiu de `PENDING`. Quando o relay publicar, o worker
   encontra o pedido fora de `PENDING` e não chama o ERP.

As rotas `/devtools` só existem fora de produção (`NODE_ENV !== 'production'`) e aparecem no `/docs` com a
tag `devtools`.

O roteiro completo está em [`http/orders-flow.http`](../http/orders-flow.http), no formato da extensão REST
Client do VS Code: fluxo normal até `INVOICED`, cada desfecho forçado pela rota de devtools (com a devolução
do estoque no `FAILED`) e o ERP instável levando o worker sozinho a `RECONCILING` (timeout, resposta perdida
e ERP fora do ar).

## ERP instável

O `FakeErpService` responde em menos de 1 ms e nunca falha. Para ver os caminhos de falha rodando a API
(timeout, `503`, fallback do cache, `RECONCILING`), fora de produção o ERP passa pelo `UnstableErpService`,
um decorator que injeta latência e falhas. A configuração muda com a API no ar e vale na hora para a vitrine,
o checkout e o worker. A API sempre sobe com o ERP saudável, e um restart zera as falhas.

```bash
curl -X PUT localhost:3000/devtools/erp/faults/scenarios/down   # aplica um cenário pronto
curl localhost:3000/devtools/erp/faults                         # configuração em vigor
curl -X DELETE localhost:3000/devtools/erp/faults               # volta ao ERP saudável
```

| Cenário | Configuração | O que mostra |
|---|---|---|
| `slow` | Latência de 800 ms + jitter de até 400 ms | Ganho do cache: `erp;dur` alto no `miss` e `0` no `hit` do `Server-Timing` |
| `down` | Toda chamada falha | Vitrine em `stale-if-error` (ou `503` sem cache); checkout segue `202` pelo espelho, até passar a tolerância sem sync |
| `no-response` | Nenhuma chamada responde | Os timeouts: a vitrine responde `503` no prazo e o sync desiste da página, nada fica pendurado |
| `flaky` | 20% de falha, 10% sem resposta, 200 ms de latência | Mistura realista: backoff do refresh do cache |
| `slow-invoicing` | Latência de 5 s só no `createInvoice` | Pedido `PENDING` por 3 s no status, até o timeout da fatura levar a `RECONCILING` |
| `invoice-down` | Falha só no `createInvoice` | `RECONCILING` por erro do ERP |
| `invoice-lost-response` | O ERP emite a nota e a resposta se perde | `RECONCILING`: a nota existe e a loja não sabe; a reconciliação acha a nota (`found_invoice`) |
| `lookup-down` | Falha só na consulta da nota | A reconciliação sem resposta do ERP: nada muda, nova tentativa depois |
| `sync-down` | Falha só na leitura dos produtos alterados | O espelho parado: `products.sync_failed` a cada ciclo e, passada a tolerância, checkout `503` e `products.sync_stalled` |
| `manual-invoicing` | Todo `createInvoice` fica preso até um desfecho manual | O ERP terminando a chamada antes ou depois do timeout, quando se quer (abaixo) |

Para uma combinação própria, `PUT /devtools/erp/faults` com `latencyMs`, `latencyJitterMs`, `failureRate`,
`hangRate`, `lostResponseRate`, `holdRate` (frações de 0 a 1, soma até 1) e `operations` (`listProducts`,
`getProductsByIds`, `listProductsUpdatedSince`, `createInvoice`, `findInvoiceByOrderId`); campo ausente fica saudável. O log `erp.faults_changed` registra cada
mudança, e `erp.fault_injected` (`debug`) registra cada falha sorteada.

- **Só nesta instância:** a configuração fica em memória, então com várias instâncias cada uma tem a sua.
- **Rejeição:** o caminho `FAILED` se testa com `PUT /devtools/orders/{orderId}/status` ou com o modo
  manual (`reject`).
- **Em produção** não há decorator nem rota: o ERP entra direto.

**Modo manual.** Com taxas aleatórias, o caso mais perigoso da reconciliação (o ERP termina a chamada depois
do nosso timeout) não se reproduz quando se quer. No cenário `manual-invoicing`, cada `createInvoice` fica
preso no ERP simulado até alguém escolher o desfecho. A chamada continua presa depois do timeout de quem
chamou (`callerWaiting: false`): soltar com `answer` nesse momento emite uma nota que a loja não recebeu.

```bash
curl -X PUT localhost:3000/devtools/erp/faults/scenarios/manual-invoicing
# checkout; depois de 3 s (ERP_INVOICE_TIMEOUT_MS) o pedido está RECONCILING
curl localhost:3000/devtools/erp/held-calls                     # chamadas presas, com orderId
curl -X POST localhost:3000/devtools/erp/held-calls/<callId>/release \
  -H 'content-type: application/json' -d '{"outcome":"answer"}'  # o ERP emite a nota agora
curl -X POST localhost:3000/devtools/reconciliation/run         # found_invoice: INVOICED, sem nota nova
```

| `outcome` | No ERP | Quem chamou ainda espera | Quem chamou já desistiu |
|---|---|---|---|
| `answer` | Executa a chamada (emite a nota) | Recebe o resultado | Ninguém recebe: nota emitida depois do timeout |
| `reject` | Nada emitido; só `createInvoice` | Fatura rejeitada: `FAILED` | Ninguém recebe |
| `fail` | Nada executado | ERP indisponível: `RECONCILING` | Ninguém recebe |

`DELETE /devtools/erp/faults` para de prender as próximas chamadas, mas não solta as presas. Para ver um
`reject` chegar ao worker, suba com `ERP_INVOICE_TIMEOUT_MS=60000`. O `POST /devtools/reconciliation/run`
ignora a janela de acomodação e o backoff, então use depois do timeout do faturamento.

## Retry e DLQ

Quando o worker lança erro, a queue faz retry com **backoff exponencial e full jitter** e, esgotados os
attempts, guarda a mensagem numa **DLQ** no banco. Nenhuma mensagem some em silêncio.

- **O retry repete o handler, não a chamada ao ERP.** O claim do faturamento impede a segunda chamada:

  | Situação | Tratamento |
  |---|---|
  | Banco fora antes do claim | Retry: nada foi feito ainda |
  | ERP com timeout ou erro técnico | Sem retry: `RECONCILING` (chamar de novo poderia faturar duas vezes) |
  | ERP rejeita o pedido | Sem retry: `FAILED` |
  | Falha ao gravar o desfecho depois da resposta do ERP | Retry: a nova delivery encontra o claim e deixa o pedido para a reconciliação. O log `order.outcome_not_recorded` guarda o `invoiceId` |
  | Payload inválido ou pedido inexistente | Direto para a DLQ (`NonRetryableMessageError`) |

- **Backoff com jitter:** o delay antes do attempt `n + 1` é sorteado entre 0 e
  `min(QUEUE_RETRY_MAX_MS, QUEUE_RETRY_BASE_MS × 2^(n−1))`. O jitter espalha os retries: sem ele, as
  mensagens que falharam juntas (o banco caiu para todas) voltariam todas no mesmo instante. Com os padrões
  (`QUEUE_MAX_ATTEMPTS=5`, base 1 s), são até cerca de 15 s antes da DLQ.
- **Sem bloquear a queue:** a mensagem espera o retry fora da queue, e as outras seguem sendo entregues.
- **DLQ no banco** (`dead_letter_messages`): guarda a mensagem inteira (payload, `correlation_id`), os
  attempts, o motivo (`max_attempts`, `non_retryable` ou `shutdown`) e o último erro. No shutdown, o que
  aguardava retry vai para a DLQ em vez de se perder. Se nem a DLQ gravar, a mensagem vai inteira para um
  log `fatal` (`queue.dead_letter_failed`).
- **Logs:** `queue.retry_scheduled` e `queue.dead_lettered`, com o `correlationId` do checkout.

Para consultar a DLQ com `make psql`:

```sql
select message_id, type, reason, attempts, last_error, dead_lettered_at
from dead_letter_messages order by dead_lettered_at desc;
```

Para reprocessar ou descartar as mensagens, ver [Operação](operacao.md#operação).

**Simplificações** (cada uma com o passo que a resolve):
- **Só no modo em memória (sem `RABBITMQ_URL`):**
  - **Worker no processo da API:** a fila em memória não atravessa processos, então API e worker sobem
    juntos no `server.ts`. Com RabbitMQ, o worker roda em processo próprio e escala e reinicia sem afetar a
    API.
  - **Mensagens só em memória:** se o processo cair, as mensagens já publicadas e não processadas se perdem
    (o outbox já as marcou como publicadas). Com RabbitMQ, a fila é durável e a mensagem só sai depois do
    ack.
- **Pedido fora do job de reconciliação:** um pedido que esgota as tentativas sem resposta do ERP fica
  `RECONCILING` até alguém resolver à mão, pelas rotas de [Operação](operacao.md#operação).

## Fila lenta

O checkout não publica na queue: grava o pedido e o evento no outbox e responde `202`. Por isso um broker
lento não derruba a venda; ele atrasa o faturamento, e o pedido fica mais tempo em `PENDING`, com o estoque
reservado. Nada se perde, e o alerta de outbox parado (ver [Operação](operacao.md#operação)) avisa.

O que acontece no relay do outbox com o broker lento para confirmar o publish:

- **O banco não é afetado:** o relay publica fora de transação, então nenhuma conexão do pool fica presa
  esperando o broker.
- **O relay sempre avança:** cada evento confirmado é marcado, mesmo que o seguinte falhe. Um timeout
  encerra o ciclo e devolve só os eventos que faltavam.
- **Vazão limitada pelo confirm:** o relay publica um evento por vez e espera o confirm de cada um. Com
  confirm de 100 ms, são cerca de 10 eventos por segundo por relay.
- **Publish que estourou o timeout pode ter chegado:** o evento volta no ciclo seguinte e o worker ignora
  a repetida pelo claim do pedido, então o ERP não é chamado duas vezes.

Com muitos acessos, o mais comum é a queue acumular: o checkout aceita pedidos mais rápido do que o worker
fatura, porque o worker é limitado pelo ERP (`RABBITMQ_PREFETCH` e `ERP_INVOICE_TIMEOUT_MS`). A queue
principal não tem tamanho máximo.

**Evolução:**
- **Publicar o batch em paralelo:** só se a carga mostrar que a vazão do relay é o gargalo.
- **Escalar o worker pelo tamanho da queue:** mais consumers quando a queue acumula, até o limite que o ERP
  aguenta.
