# Checkout, status e outbox

## Checkout (`POST /checkout`)

```bash
curl -i -X POST http://localhost:3000/checkout -H 'content-type: application/json' \
  -H "idempotency-key: $(uuidgen)" \
  -d '{"items":[{"productId":"case-iphone-15-silicone","quantity":2,"expectedUnitPriceCents":5990}]}'
```

```http
HTTP/1.1 202 Accepted
Location: /orders/0f8fad5b-d9cb-469f-a165-70867728950e/status

{"data":{"orderId":"0f8fad5b-d9cb-469f-a165-70867728950e","status":"PENDING","totalCents":11980,"currency":"BRL"},
 "meta":{"requestId":"..."}}
```

O `Location` segue o padrão async request-reply: aponta para onde acompanhar o pedido (ver
[Status do pedido](#status-do-pedido-get-ordersorderidstatus)). O faturamento no ERP é assíncrono; o `202` diz que o pedido foi aceito com
estoque reservado, não que foi faturado.

| Status | `code` | Quando |
|---|---|---|
| `400` | `IDEMPOTENCY_KEY_MISSING` / `IDEMPOTENCY_KEY_INVALID` | Sem o header `Idempotency-Key`, ou vazio ou com mais de 255 caracteres |
| `422` | `IDEMPOTENCY_KEY_REUSED` | A chave já foi usada com outro corpo; nada é reservado |
| `422` | `VALIDATION_ERROR` | Corpo inválido, mais de 100 itens ou `productId` repetido |
| `422` | `PRODUCT_NOT_FOUND` | Produto inexistente no ERP |
| `409` | `PRICE_CHANGED` | O preço atual difere do `expectedUnitPriceCents`; `errors` traz o preço novo |
| `409` | `OUT_OF_STOCK` | Algum item sem estoque; nada é reservado |
| `503` | `PRICING_UNAVAILABLE` | ERP com erro ou sem resposta no prazo (`ERP_PRICING_TIMEOUT_MS`); `Retry-After: 5` |

- **Sem venda além do estoque:** cada item é reservado com um `UPDATE ... SET available = available - n
  WHERE product_id = ? AND available >= n`. A condição e a escrita são um comando só, então o banco trava
  a linha e duas compras nunca decidem pelo mesmo saldo (nada de ler o saldo e depois escrever). Reserva e
  pedido ficam numa transação: pedido com vários itens reserva tudo ou nada. Os itens são travados em
  ordem de `productId`, o que evita deadlock entre pedidos `(A, B)` e `(B, A)`. O `check (available >= 0)`
  da tabela é a rede de segurança.
- **Prova:** `test/orders/checkout-concurrency.test.ts` dispara 50 checkouts simultâneos para 5 unidades e
  exige exatamente 5 respostas `202`, 45 respostas `409` e saldo 0. O PGlite atende uma conexão por vez,
  então a prova real é a mesma suíte em PostgreSQL (`TEST_DATABASE_URL`). Trocar a reserva por um
  check-then-act faz o PostgreSQL aceitar as 50 compras e o teste falhar.
- **Preço:** o checkout lê o preço direto do ERP, nunca do cache, numa chamada por pedido, com timeout e
  fora da transação (I/O externo não segura conexão nem lock). O custo é depender do ERP: fora do ar,
  a resposta é `503`. Como a vitrine tem cache, ela pode mostrar um preço defasado; por isso o cliente
  envia o preço que viu (`expectedUnitPriceCents`) e, se mudou, recebe `409 PRICE_CHANGED` com o novo
  valor. Ninguém paga um preço diferente do mostrado sem saber.
- **Idempotência (`Idempotency-Key`):** o header é obrigatório (draft da IETF *The Idempotency-Key HTTP
  Header Field*, padrão usado por Stripe e PayPal). O cliente gera um UUID por compra e repete o mesmo
  valor em todo retry ou duplo clique: a repetição devolve o mesmo pedido, com o mesmo `Location` e o header
  `Idempotent-Replayed: true`, sem chamar o ERP nem reservar estoque de novo. A mesma chave com outro corpo
  responde `422 IDEMPOTENCY_KEY_REUSED`, em vez de esconder o erro devolvendo o pedido anterior. O corpo é
  comparado pelo SHA-256 dos itens validados, então espaços e ordem dos campos no JSON não contam.
- **Como funciona:** a chave e o hash ficam no próprio pedido, numa coluna `unique`, gravados na mesma
  transação da reserva. Uma repetição depois do primeiro checkout encontra a chave antes de chamar o ERP.
  Repetições simultâneas podem passar todas por essa consulta: aí o banco decide. A transação que chega
  depois espera a primeira, falha no insert do pedido (antes de reservar qualquer estoque) e devolve o
  pedido da primeira. Sem lock distribuído e sem estado "em processamento". O teste de concorrência manda 20
  repetições simultâneas da mesma chave e exige um pedido só e o estoque descontado uma vez.
- **Evoluções do preço:** um worker que atualiza o cache pelo `updated_at` do ERP reduziria a defasagem
  da vitrine (último passo do plano, opcional). A médio prazo, catálogo e preço sincronizados para o
  PostgreSQL da loja deixariam o checkout ler preço e reservar estoque na mesma transação, sem depender
  do ERP.
- **Simplificações:** teto técnico de 100 itens por pedido (contra payload abusivo e transação longa, não
  é regra de negócio); sem limite de quantidade por item além do estoque; `productId` repetido é recusado
  em vez de somado; moeda única (BRL).
- **Simplificações da idempotência:** a chave não expira (o draft sugere expiração; aqui ela vive com o
  pedido); o escopo é global, porque não há autenticação (com login, a chave seria por cliente); e um
  checkout que falha (`409`, `422`, `503`) não grava a chave, então repetir com ela executa de novo. Isso é
  seguro porque a falha não deixa efeito: a reserva é tudo ou nada.

## Status do pedido (`GET /orders/{orderId}/status`)

O cliente segue o `Location` devolvido pelo checkout:

```bash
curl -i http://localhost:3000/orders/0f8fad5b-d9cb-469f-a165-70867728950e/status
```

```http
HTTP/1.1 200 OK
Cache-Control: no-store
Retry-After: 2

{"data":{"orderId":"0f8fad5b-d9cb-469f-a165-70867728950e","status":"PENDING","totalCents":11980,
 "currency":"BRL","createdAt":"2026-12-06T12:00:00.000Z"},"meta":{"requestId":"..."}}
```

| Status | Significado | Final |
|---|---|---|
| `PENDING` | Estoque reservado, aguardando faturamento no ERP | Não |
| `INVOICED` | Faturado no ERP | Sim |
| `RECONCILING` | O ERP não respondeu no prazo; o resultado está sendo confirmado (timeout não é falha) | Não |
| `FAILED` | O ERP recusou o faturamento; o estoque é liberado | Sim |

- **Polling:** enquanto o status não é final, a resposta traz `Retry-After: 2`, o intervalo sugerido para
  consultar de novo. Status final não traz o header.
- **Sem cache:** `Cache-Control: no-store`, porque o status muda com o tempo.
- **Erros:** `404 ORDER_NOT_FOUND` para pedido inexistente; `422 VALIDATION_ERROR` para `orderId` fora do
  formato UUID (também evita mandar ao banco um valor que a coluna `uuid` recusaria).
- **Simplificação:** não há autenticação, então quem tem o `orderId` consulta o pedido. O id é um UUID
  aleatório, que não dá para adivinhar; com login, a rota checaria o dono do pedido.

## Outbox: o evento do pedido

O faturamento no ERP é assíncrono: o checkout responde `202` e um worker fatura depois. O problema é
avisar esse worker sem perder nem inventar pedido:

- **Publicar na fila antes de gravar o pedido:** se a transação falhar depois (sem estoque, queda do
  banco), o worker fatura um pedido que não existe.
- **Publicar depois de gravar:** se o processo cair entre o commit e a publicação, ou a fila estiver fora,
  o pedido fica `PENDING` para sempre, com o estoque reservado e sem faturamento.

Nenhum dos dois. O checkout grava o evento `order.placed` na tabela `outbox_events` **na mesma transação**
que reserva o estoque e cria o pedido: os dois são gravados juntos ou nenhum é. Um relay separado lê os
eventos pendentes e publica na fila, marcando `published_at`. Se cair no meio, publica de novo, por isso o
consumidor deduplica pelo `eventId` e o faturamento é idempotente pelo `orderId`.

```json
{
  "eventId": "19742e2c-66b4-49ac-97eb-28d92c857fed",
  "type": "order.placed",
  "version": 1,
  "occurredAt": "2026-12-06T19:49:08.308Z",
  "orderId": "c6d45322-a4f1-4138-acee-e26fc1d4c231",
  "totalCents": 9980,
  "currency": "BRL",
  "items": [{ "productId": "produto_estoque_alto", "quantity": 2, "unitPriceCents": 4990 }]
}
```

- **Tudo o que o faturamento precisa:** itens, preços e total viajam no evento; o worker não consulta o
  banco da loja para montar a nota.
- **`version`:** eventos ficam parados no outbox, na fila ou na DLQ enquanto o código muda. Se o formato
  mudar, o consumidor sabe qual schema aplicar a cada evento; versão desconhecida falha na validação (zod)
  em vez de ser faturada errado.
- **`correlation_id` e `trace_context`:** a linha do outbox guarda o `x-correlation-id` e o trace
  (`traceparent`) da requisição, para ligar o log e o trace do worker à compra que o originou.
- Checkout sem estoque, replay da `Idempotency-Key` e chave reutilizada não gravam evento. O teste de
  concorrência confere exatamente um evento por pedido (5 eventos para 50 compras disputando 5 unidades; 1
  evento para 20 repetições simultâneas da mesma chave).
- **Ver os eventos:** depois de um checkout, `published_at` mostra quando o relay publicou
  (ver [Fila e worker](fila-e-worker.md)):

```bash
make psql
select type, aggregate_id, correlation_id, published_at from outbox_events order by created_at desc limit 5;
```
