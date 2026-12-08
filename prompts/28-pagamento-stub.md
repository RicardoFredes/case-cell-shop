# 28 - Pagamento simulado: worker de pagamento antes do faturamento

## Objetivo

Hoje o pedido vai direto da reserva ao faturamento: o `HandleOrderPlacedUseCase` consome `order.placed`,
faz o claim e chama `erp.createInvoice`. Nenhuma peça representa o gateway de pagamento, então a
arquitetura não mostra onde o cliente é cobrado nem o que acontece com a cobrança quando o ERP rejeita o
pedido.

**Decisão: o pagamento ganha um worker próprio, que roda antes do faturamento e conversa com ele por
evento.** O worker de pagamento consome `order.placed`, autoriza no gateway e grava, na mesma transação,
`payment_status = AUTHORIZED` e o evento `order.paid` no outbox. O faturamento deixa de consumir
`order.placed` e passa a consumir `order.paid`. Cada mensagem tem uma chamada externa só: uma falha do ERP
não repete a chamada ao gateway, e o faturamento nunca vê pedido sem pagamento autorizado.

O `POST /checkout` não chama o gateway: continua respondendo `202` depois da reserva. O dinheiro só sai
com a nota emitida: um worker de timer captura a autorização do pedido `INVOICED` ou cancela a do pedido
`FAILED`.

O gateway é um contrato `PaymentGateway` com uma implementação fake que sempre aprova. O passo mostra onde
o gateway fica no desenho, não simula o gateway: recusa do cartão e falhas ligáveis ficam de fora e são
registradas como limitação no README.

O gateway real deduplica pela chave de idempotência, ao contrário do ERP. Por isso a autorização não
precisa de claim nem de `RECONCILING`: repetir a chamada com o mesmo `orderId` devolve o mesmo resultado.

**Pré-requisitos:** passo 14 (Outbox), passo 16 (Faturamento,
`src/modules/orders/use-cases/handle-order-placed.use-case.ts`), passo 18 (Retry e DLQ), passo 19
(Reconciliação) e o padrão de workers em `src/workers/`, montados por `src/composition/worker.ts`.

## Escopo

- Contrato `PaymentGateway` e `FakePaymentGateway` em `src/infra/payment/`.
- Colunas `payment_status` e `payment_id` em `orders`, com migration.
- Evento `order.paid` e o `AuthorizePaymentUseCase`, que consome `order.placed`.
- Faturamento consumindo `order.paid`, com o use case renomeado para `HandleOrderPaidUseCase`.
- Despacho por tipo de evento na queue (`routeByType`) e o worker `order-events`.
- `SettlePaymentsUseCase` e o worker `payment-settlement` (captura e cancelamento).
- Campo `payment` opcional no body do `POST /checkout` e `paymentStatus` no `GET /orders/{orderId}/status`.
- Documentação e diagramas.
- Fica de fora:
  - uma queue por worker: os dois eventos passam pela mesma queue e dividem o mesmo prefetch, então um
    ERP lento atrasa as autorizações (limitação registrada no README; evolução para dar a cada
    dependência externa o seu limite);
  - recusa do pagamento: o fake sempre aprova, e não há estado nem erro de recusa (limitação no README);
  - falhas simuladas do gateway e rota de devtools para ele: o timeout é tratado no código e provado só
    em unit test, com dublê;
  - Pix e boleto: pagamento que chega depois por webhook, e a reserva que expira sem pagamento (evolução,
    registrada no README);
  - validar, gravar ou repassar os dados de `payment`: o campo é só ilustrativo;
  - antifraude, parcelamento e estorno depois da captura;
  - alerta para pagamento sem captura ou cancelamento (evolução; este passo só loga);
  - circuit breaker e teto global de chamadas ao ERP ou ao gateway (evolução, registrada no README);
  - status novo no pedido: `ORDER_STATUSES` continua com os quatro valores;
  - liberar a reserva de pedido `PENDING` cuja mensagem foi para a DLQ (pendência conhecida do passo 26).

## Fluxo e estados

Uma compra, do checkout à captura:

| Etapa | Quem | O que faz |
|---|---|---|
| Checkout | API | Reserva o estoque, grava o pedido `PENDING` e o evento `order.placed` no outbox, responde `202` |
| Pagamento | `AuthorizePaymentUseCase` | Consome `order.placed`, autoriza no gateway, grava `AUTHORIZED` e o evento `order.paid` |
| Faturamento | `HandleOrderPaidUseCase` | Consome `order.paid`, faz o claim, chama o ERP e grava o desfecho |
| Captura | `SettlePaymentsUseCase` | Lê os pedidos com desfecho e captura ou cancela no gateway |

O relay do outbox publica os dois eventos; ele não muda.

`payment_status` é separado do status do pedido. `null` significa que a autorização ainda não aconteceu.

| De | Para | Quem | Quando |
|---|---|---|---|
| `null` | `AUTHORIZED` | `AuthorizePaymentUseCase` | O gateway autorizou |
| `AUTHORIZED` | `CAPTURED` | `SettlePaymentsUseCase` | O pedido está `INVOICED` |
| `AUTHORIZED` | `CANCELLED` | `SettlePaymentsUseCase` | O pedido está `FAILED` |

Pedido `PENDING` ou `RECONCILING` com pagamento `AUTHORIZED` espera: o desfecho do faturamento ainda não
existe.

## Requisitos

### 1. Contrato (`src/infra/payment/payment-gateway.ts`)

```ts
interface PaymentGateway {
  authorize(request: PaymentAuthorizationRequest, options?: PaymentCallOptions): Promise<{ paymentId: string }>;
  capture(paymentId: string, options?: PaymentCallOptions): Promise<void>;
  cancel(paymentId: string, options?: PaymentCallOptions): Promise<void>;
}
```

- `PaymentAuthorizationRequest`: `{ orderId, totalCents, currency }`. O `orderId` é a chave de
  idempotência.
- `PaymentCallOptions`: `{ signal?: AbortSignal }`, como o `ErpCallOptions`.
- **Idempotência é contrato:** `authorize` com o mesmo `orderId` devolve o mesmo `paymentId` sem autorizar
  de novo; `capture` e `cancel` repetidos não fazem nada.
- Qualquer erro, timeout incluído, deixa o desfecho desconhecido. Não há erro de recusa.
- `src/infra/payment/index.ts` exporta só o contrato e o fake.

### 2. Fake (`src/infra/payment/fake-payment-gateway.ts`)

- `FakePaymentGateway implements PaymentGateway`, em memória, com as autorizações guardadas por `orderId`.
- Sempre aprova. Sem cenários, sem latência e sem falha simulada.

### 3. Schema (`src/modules/orders/database/orders.schema.ts`)

- `payment_status` (`text`, nullable): `AUTHORIZED`, `CAPTURED` ou `CANCELLED`. Os valores e o tipo
  `PaymentStatus` ficam em `src/modules/orders/payment-status.ts`.
- `payment_id` (`text`, nullable): id devolvido pelo gateway.
- Migration gerada com `pnpm db:generate`.

### 4. Evento (`src/modules/orders/events/order-paid.event.ts`)

- `ORDER_PAID = 'order.paid'` e `OrderPaidEventSchema`, com `version: 1`.
- Mesmos campos do `order.placed` (`eventId`, `occurredAt`, `orderId`, `totalCents`, `currency`, `items`)
  mais `paymentId`. O faturamento continua sem ler o banco para montar a nota.
- Exportado pelo `index.ts` do módulo `orders`.

### 5. Repositório (`OrderRepository` e `DrizzleOrderRepository`)

- `PlacedOrder` ganha `paymentStatus: PaymentStatus | null`.
- `markPaymentAuthorized(orderId, authorization): Promise<boolean>`, com `authorization` =
  `{ paymentId, event, correlationId, traceContext? }`. Numa transação só: grava `AUTHORIZED` e o
  `payment_id` se `payment_status is null`, e insere o evento `order.paid` no outbox. Devolve `false`, sem
  gravar o evento, quando outra delivery já autorizou.
- **Não olha o status do pedido:** se o pedido já saiu de `PENDING` (por operação manual), a autorização
  fica registrada, o faturamento ignora o `order.paid` e o settlement cancela o pagamento.
- `findPaymentsToSettle(limit): Promise<PaymentToSettle[]>`: pedidos com `payment_status = AUTHORIZED` e
  status `INVOICED` ou `FAILED`, mais antigos primeiro. `PaymentToSettle`: `{ orderId, paymentId, action }`,
  com `action` `capture` ou `cancel`.
- `markPaymentCaptured(orderId)` e `markPaymentCancelled(orderId)`: só mudam um pagamento `AUTHORIZED` e
  devolvem se mudaram.

### 6. Autorização (`src/modules/orders/use-cases/authorize-payment.use-case.ts`)

`AuthorizePaymentUseCase.execute(message)`, com dependências `orders`, `payments:
Pick<PaymentGateway, 'authorize'>`, `paymentTimeoutMs`, `logger`, `meter` e `tracer`.

| Situação | Tratamento |
|---|---|
| Payload inválido | Log `order_event.invalid` (`error`) e `NonRetryableMessageError('invalid_payload')` |
| Pedido não existe | Log `order_event.order_not_found` (`error`) e `NonRetryableMessageError('order_not_found')` |
| Pedido fora de `PENDING`, ou `paymentStatus` já preenchido | Log `order_event.duplicate` (`info`); não chama o gateway |
| Gateway autoriza | `markPaymentAuthorized`; se devolveu `true`, log `payment.authorized` (`info`, com `paymentId`) |
| Timeout ou erro do gateway | Log `payment.authorize_uncertain` (`warn`, com `reason` `timeout` ou `error`) e o erro é relançado: a queue faz o retry com backoff |

- A chamada usa `withTimeout` com `paymentTimeoutMs` e `operation: 'payment.authorize'`.
- **Timeout não é falha:** o pedido continua `PENDING`, com a reserva, e nunca vai a `FAILED` por causa do
  gateway. O retry repete `authorize` com o mesmo `orderId`, sem cobrar duas vezes. Esgotados os attempts,
  a mensagem vai para a DLQ como qualquer outra.
- O evento `order.paid` leva os itens e o total do `order.placed`, um `eventId` novo, e o `correlationId` e
  o trace context da mensagem recebida, para o trace seguir do checkout ao ERP.
- Roda com `runWithRequestContext` e num span `orders.authorize_payment`, como o faturamento faz com
  `orders.invoice`.
- Counter `orders.payment.outcomes`, com `outcome` `authorized` ou `uncertain`.

### 7. Faturamento (`src/modules/orders/use-cases/handle-order-paid.use-case.ts`)

- `HandleOrderPlacedUseCase` é renomeado para `HandleOrderPaidUseCase` (arquivo e spec com `git mv`) e
  valida a mensagem com `OrderPaidEventSchema`.
- A regra não muda: claim, timeout, `INVOICED`, `FAILED`, `RECONCILING`, logs e o counter
  `orders.invoicing.outcomes` ficam como estão. O use case não conhece o gateway.

### 8. Despacho por tipo (`src/infra/queue/route-by-type.ts`)

- `routeByType(handlers: Record<string, MessageHandler>, logger): MessageHandler`: entrega a mensagem ao
  handler do `message.type`.
- Tipo sem handler: log `queue.unknown_message_type` (`error`, com `type` e `messageId`) e
  `NonRetryableMessageError('unknown_message_type')`. A mensagem vai para a DLQ, nunca é descartada.
- O contrato `Queue` não muda: continua um consumer por queue.

### 9. Settlement (`src/modules/orders/use-cases/settle-payments.use-case.ts`)

- `SettlePaymentsUseCase` com `runOnce(): Promise<{ captured: number; cancelled: number; failed: number }>`.
- Um ciclo lê `findPaymentsToSettle(batchSize)` e, para cada pagamento, chama `capture` ou `cancel` com
  `withTimeout` (`paymentTimeoutMs`) e grava o desfecho.
- **Sem lock nem lease:** duas réplicas podem pegar o mesmo pagamento, e a segunda chamada não faz nada no
  gateway. A marca é condicional (`AUTHORIZED → ...`), então só uma réplica loga o desfecho.
- Timeout ou erro: log `payment.settlement_failed` (`warn`, com `orderId`, `action` e `err`). O pagamento
  continua `AUTHORIZED` e volta no ciclo seguinte. Um erro não interrompe o batch.
- Logs `payment.captured` e `payment.cancelled` (`info`, com `orderId` e `paymentId`).
- Exportado pelo `index.ts` do módulo `orders`.

### 10. Workers (`src/workers/`)

- `order-placed.worker.ts` é renomeado para `order-events.worker.ts`. `orderEventsWorker({ queue,
  authorizePayment, handleOrderPaid, logger })` declara o worker `order-events`, com trigger `queue` e
  `handle` = `routeByType({ 'order.placed': ..., 'order.paid': ... })`. O arquivo só declara o mapa; a
  regra continua nos use cases.
- `payment-settlement.worker.ts`: `paymentSettlementWorker({ settlePayments, intervalMs })`, de nome
  `payment-settlement`, trigger `interval`.
- Os dois exportados em `src/workers/index.ts`.

### 11. Contrato HTTP (`src/modules/orders/http/order.schema.ts`)

- `CheckoutRequestSchema` ganha `payment`, opcional: um objeto livre (`z.record(z.string(), z.unknown())`),
  sem validação dos campos. Exemplo no OpenAPI: `{ "method": "card", "token": "tok_fake" }`. A descrição
  diz que é ilustrativo e que o serviço não lê o conteúdo.
- `payment` **não entra** no `requestHash`: a mesma `Idempotency-Key` com os mesmos itens e outro `payment`
  é replay, não `422`.
- `payment` não é gravado, não vai em evento nenhum e não aparece em log.
- `OrderStatusSchema` ganha `paymentStatus` (`AUTHORIZED`, `CAPTURED`, `CANCELLED` ou `null`), e a
  descrição do `PENDING` passa a dizer "aguardando pagamento e faturamento".

### 12. Montagem

- `src/composition/infra.ts`: cria o `FakePaymentGateway` e o expõe como `payments`.
- `src/composition/use-cases.ts`: cria o `AuthorizePaymentUseCase` e o `SettlePaymentsUseCase`, e troca
  `handleOrderPlaced` por `handleOrderPaid`.
- `src/composition/worker.ts`: `orderEventsWorker` no lugar do `orderPlacedWorker`, e
  `paymentSettlementWorker` na lista do `startWorker`.
- `src/config.ts` e `.env.example`:

  | Variável | Padrão | O que é |
  |---|---|---|
  | `PAYMENT_TIMEOUT_MS` | `3000` | Timeout de cada chamada ao gateway |
  | `PAYMENT_SETTLEMENT_INTERVAL_MS` | `10000` | Intervalo entre ciclos de captura e cancelamento |
  | `PAYMENT_SETTLEMENT_BATCH_SIZE` | `50` | Pagamentos por ciclo |

### 13. Documentação

- `README.md`, "Simplificações e limitações": o item "Sem pagamento" é trocado por este, e o item "Sem Pix
  nem boleto" fica como está:

  > **Pagamento simulado, só o caminho de sucesso:** o desafio dispensa pagamento real, então o gateway é
  > um stub que sempre aprova. Ele existe para mostrar onde o pagamento fica no desenho: um worker
  > autoriza antes do faturamento, captura quando a nota sai e cancela a autorização se o ERP rejeitar o
  > pedido. Recusa do cartão e falhas do gateway não são simuladas, e os dados de `payment` no checkout
  > são ilustrativos: não são validados nem gravados
  > (ver [respostas conceituais](docs/respostas-conceituais.md#onde-entra-o-pagamento)).

- `README.md`, "Simplificações e limitações", item novo:

  > **Uma fila para pagamento e faturamento:** os dois eventos passam pela mesma fila e dividem o mesmo
  > limite de mensagens simultâneas. Se o ERP ficar lento, as notas seguram as vagas e as autorizações
  > esperam atrás delas. Uma fila por worker daria a cada serviço externo o seu limite.

- `README.md`, "Rodar e testar em 1 minuto" e "Como funciona": o texto do fluxo cita o pagamento antes do
  faturamento. Confira o tempo de `PENDING → INVOICED` prometido, agora com duas passagens pelo outbox.
- `docs/checkout.md`: o campo `payment`, os estados do pagamento, o `paymentStatus` no status do pedido e
  um diagrama do fluxo de uma compra passo a passo (um passo por linha, uma coluna por componente: Cliente,
  API, PostgreSQL, Relay, RabbitMQ, Pagamento, Gateway, Faturamento, ERP), com fonte HTML em
  `docs/diagramas/` e imagem em `docs/img/`.
- `docs/fila-e-worker.md`: os dois eventos, o despacho por tipo, a tabela de workers (`order-events` no
  lugar do worker de faturamento, e `payment-settlement`) e os eventos de log novos.
- `docs/respostas-conceituais.md`, seção "Onde entra o pagamento": separa o que está implementado
  (autorização, captura e cancelamento com o stub, em worker próprio) do que um gateway real exigiria
  (autorização síncrona na request para devolver a recusa na hora, Pix e boleto por webhook, reserva que
  expira), e troca "um status a mais" pela coluna `payment_status`.
- `docs/diagramas/architecture.html` e as imagens `docs/img/arquitetura-light.png` e
  `docs/img/arquitetura-dark.png`: o card do gateway ao lado do ERP e o job de pagamento antes do
  faturamento, cada job ligado a um sistema externo só.
- `http/orders-flow.http`: `payment` no checkout.

## Testes

Seguindo a skill `testing`.

**Fake, unit test** (`src/infra/payment/fake-payment-gateway.spec.ts`):
- Business rules:
  - `authorize` repetido para o mesmo `orderId` devolve o mesmo `paymentId`;
  - `capture` e `cancel` repetidos não lançam.
- Happy path:
  - `authorize` devolve um `paymentId`.

**Despacho, unit test** (`src/infra/queue/route-by-type.spec.ts`):
- Edge cases:
  - tipo sem handler lança `NonRetryableMessageError` e loga `queue.unknown_message_type`.
- Happy path:
  - entrega a mensagem só ao handler do seu tipo, com o `DeliveryInfo`.

**Autorização, unit test** (`src/modules/orders/use-cases/authorize-payment.use-case.spec.ts`):
- Invalid input:
  - payload inválido lança `NonRetryableMessageError` sem chamar o gateway.
- Dependency failures:
  - timeout do gateway relança o erro, loga `payment.authorize_uncertain` e não grava nada;
  - erro do gateway tem o mesmo tratamento, com `reason: 'error'`.
- Business rules:
  - pedido inexistente lança `NonRetryableMessageError`;
  - pedido fora de `PENDING` ou com `paymentStatus` preenchido não chama o gateway;
  - `markPaymentAuthorized` que devolve `false` não loga `payment.authorized`.
- Happy path:
  - grava a autorização com um evento `order.paid` que leva os itens, o total, o `paymentId` e o
    `correlationId` da mensagem.

**Faturamento, unit test** (`src/modules/orders/use-cases/handle-order-paid.use-case.spec.ts`):
- os cenários existentes, com a mensagem `order.paid`; nenhum cenário novo.

**Settlement, unit test** (`src/modules/orders/use-cases/settle-payments.use-case.spec.ts`):
- Dependency failures:
  - falha em um pagamento loga `payment.settlement_failed` e os seguintes do batch são processados.
- Business rules:
  - marca que devolve `false` (outra réplica chegou antes) não conta nem loga o desfecho.
- Happy path:
  - captura o pagamento do pedido `INVOICED` e cancela o do pedido `FAILED`.

**Fluxo do pagamento, integration test** (`test/integration/orders/payment-flow.test.ts`):
- Business rules:
  - `order.placed` entregue duas vezes grava um `order.paid` só e o ERP emite uma nota só;
  - ERP rejeita depois da autorização: pedido `FAILED` e, depois de um ciclo do settlement, pagamento
    `CANCELLED`;
  - pedido `RECONCILING` com pagamento `AUTHORIZED` não é tocado pelo settlement.
- Happy path:
  - checkout, relay, worker e um ciclo do settlement: pedido `INVOICED`, `paymentStatus` `CAPTURED` no
    `GET /orders/{orderId}/status`, e o trace vai do `POST /checkout` ao `erp.createInvoice`.

**Repositório, integration test** (`test/integration/orders/order.repository.test.ts`):
- `markPaymentAuthorized` concorrente grava a autorização e o evento `order.paid` uma vez só;
- `markPaymentAuthorized` grava mesmo com o pedido fora de `PENDING`;
- `findPaymentsToSettle` ignora pagamento `null` ou `CAPTURED` e pedido sem status final.

**Checkout, integration test** (`test/integration/orders/checkout.test.ts`):
- aceita o body com `payment` e sem `payment`;
- mesma `Idempotency-Key` com os mesmos itens e outro `payment` devolve o mesmo pedido como replay.

Os testes de integração dos passos 16, 18, 19 e 22 que partem de um `order.placed` e esperam a nota passam
a atravessar o outbox duas vezes. Ajuste só o necessário para o fluxo completar (mais um ciclo do relay);
os cenários e as asserções não mudam.

## Restrições

- **NÃO** chame o gateway no `POST /checkout`: a request não ganha I/O externo.
- **NÃO** chame o gateway no `HandleOrderPaidUseCase` nem o ERP no `AuthorizePaymentUseCase`: uma chamada
  externa por mensagem.
- **NÃO** grave `AUTHORIZED` e o evento `order.paid` em transações separadas: um pedido autorizado sem
  evento nunca seria faturado.
- **NÃO** faça retry do gateway em loop: timeout ou erro na autorização volta pela queue; no settlement,
  pelo ciclo seguinte.
- **NÃO** leve o pedido a `FAILED` por timeout ou erro do gateway.
- **NÃO** chame `capture` antes do pedido estar `INVOICED`.
- **NÃO** crie cenário de falha, erro de recusa, estado `DECLINED` nem rota de devtools para o gateway: o
  stub é só o caminho de sucesso.
- **NÃO** crie uma segunda queue nem mude o contrato `Queue`, a topologia do RabbitMQ ou a DLQ.
- **NÃO** mude o payload nem a `version` do `order.placed`: eventos já gravados continuam válidos.
- **NÃO** crie status novo em `ORDER_STATUSES` nem mude o claim do faturamento, a reconciliação ou as rotas
  de operação.
- **NÃO** valide, grave, logue ou coloque em evento o conteúdo de `payment`.
- **NÃO** importe `src/infra/payment` fora do composition root e dos use cases de `orders`, que dependem
  só do tipo `PaymentGateway`.
- **NÃO** renomeie eventos de log existentes.

## Critérios de Conclusão

1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. `TEST_DATABASE_URL=... pnpm test:integration` passa nos testes de `test/integration/orders/` e
   `test/integration/queue/`.
3. Com `make dev`, um `POST /checkout` com `"payment": {"method": "card", "token": "tok_fake"}` responde
   `202`, e o `GET /orders/{orderId}/status` chega a `INVOICED` com `paymentStatus` `CAPTURED`. No log
   aparecem `payment.authorized`, `order.invoiced` e `payment.captured`, nessa ordem, com o mesmo
   `correlationId`.
4. `select type from outbox_events where aggregate_id = '<orderId>' order by created_at` devolve
   `order.placed` e `order.paid`, os dois com `published_at` preenchido.
5. Com o ERP no cenário `manual-invoicing` (`PUT /devtools/erp/faults/scenarios/manual-invoicing`), um
   checkout novo loga `payment.authorized` e fica com a chamada presa. Soltando-a com `reject`
   (`POST /devtools/erp/held-calls/{callId}/release`), o pedido termina `FAILED` e o log mostra
   `payment.cancelled`, com `paymentStatus` `CANCELLED` no status.
6. No log da partida aparecem `worker.started` com `worker: "order-events"` e com
   `worker: "payment-settlement"`.
