# Checkout, status e outbox

## Checkout (`POST /checkout`)

```bash
curl -i -X POST http://localhost:3000/checkout -H 'content-type: application/json' \
  -H "idempotency-key: $(uuidgen)" \
  -d '{"items":[{"productId":"case-iphone-15-silicone","quantity":2,"expectedUnitPriceCents":5990}],
       "payment":{"method":"card","token":"tok_fake"}}'
```

```http
HTTP/1.1 202 Accepted
Location: /orders/0f8fad5b-d9cb-469f-a165-70867728950e/status

{"data":{"orderId":"0f8fad5b-d9cb-469f-a165-70867728950e","status":"PENDING","totalCents":11980,"currency":"BRL"},
 "meta":{"requestId":"..."}}
```

O campo `payment` é opcional e só ilustrativo: aceita qualquer objeto, não é validado, guardado nem
logado, e fica fora da comparação da `Idempotency-Key`. O pagamento é simulado e sempre aprovado
(ver [Pagamento](#pagamento)).

O `Location` segue o padrão async request-reply: aponta para onde acompanhar o pedido (ver
[Status do pedido](#status-do-pedido-get-ordersorderidstatus)). O faturamento no ERP é assíncrono; o `202` diz que o pedido foi aceito com
estoque reservado, não que foi faturado.

| Status | `code` | Quando |
|---|---|---|
| `400` | `IDEMPOTENCY_KEY_MISSING` / `IDEMPOTENCY_KEY_INVALID` | Sem o header `Idempotency-Key`, ou vazio ou com mais de 255 caracteres |
| `422` | `IDEMPOTENCY_KEY_REUSED` | A chave já foi usada com outro corpo; nada é reservado |
| `422` | `VALIDATION_ERROR` | Corpo inválido, mais de 100 itens ou `productId` repetido |
| `422` | `PRODUCT_NOT_FOUND` | Produto que a loja não tem no espelho do ERP (inexistente, ou ainda sem preço sincronizado) |
| `409` | `PRICE_CHANGED` | O preço atual difere do `expectedUnitPriceCents`; `errors` traz o preço novo |
| `409` | `OUT_OF_STOCK` | Algum item sem estoque; nada é reservado |
| `503` | `PRICING_UNAVAILABLE` | Nenhum sync de produtos com sucesso há mais de `ERP_OUTAGE_TOLERANCE_MS` (15 min): o espelho está velho demais para vender; `Retry-After: 5` |

- **Sem venda além do estoque:** cada item é reservado com um `UPDATE ... SET reserved = reserved + n
  WHERE product_id = ? AND on_hand - reserved >= n`. A condição e a escrita são um comando só, então o
  banco trava a linha e duas compras nunca decidem pelo mesmo saldo (nada de ler o saldo e depois
  escrever). Reserva e pedido ficam numa transação: pedido com vários itens reserva tudo ou nada. Os itens
  são travados em ordem de `productId`, o que evita deadlock entre pedidos `(A, B)` e `(B, A)`. Os
  `check (on_hand >= 0)` e `check (reserved >= 0)` da tabela são a rede de segurança.
- **Prova:** `test/integration/orders/checkout-concurrency.test.ts` dispara 50 checkouts simultâneos para 5 unidades e
  exige exatamente 5 respostas `202`, 45 respostas `409` e saldo 0. O PGlite atende uma conexão por vez,
  então a prova real é a mesma suíte em PostgreSQL (`TEST_DATABASE_URL`). Trocar a reserva por um
  check-then-act faz o PostgreSQL aceitar as 50 compras e o teste falhar.
- **Preço:** o checkout lê o preço do espelho do ERP no PostgreSQL da loja (ver
  [Espelho do ERP](#espelho-do-erp-preço-e-saldo)), nunca do cache e nunca do ERP: uma consulta por
  pedido, sem I/O externo. O preço pode estar até 1 min atrasado, e a vitrine tem cache próprio; por isso
  o cliente envia o preço que viu (`expectedUnitPriceCents`) e, se difere do espelho, recebe
  `409 PRICE_CHANGED` com o valor atual. Ninguém paga um preço diferente do mostrado sem saber.
- **Idempotência (`Idempotency-Key`):** o header é obrigatório (draft da IETF *The Idempotency-Key HTTP
  Header Field*, padrão usado por Stripe e PayPal). O cliente gera um UUID por compra e repete o mesmo
  valor em todo retry ou duplo clique: a repetição devolve o mesmo pedido, com o mesmo `Location` e o header
  `Idempotent-Replayed: true`, sem ler preço nem reservar estoque de novo. A mesma chave com outro corpo
  responde `422 IDEMPOTENCY_KEY_REUSED`, em vez de esconder o erro devolvendo o pedido anterior. O corpo é
  comparado pelo SHA-256 dos itens validados, então espaços e ordem dos campos no JSON não contam.
- **Como funciona:** a chave e o hash ficam no próprio pedido, numa coluna `unique`, gravados na mesma
  transação da reserva. Uma repetição depois do primeiro checkout encontra a chave antes de ler o preço.
  Repetições simultâneas podem passar todas por essa consulta: aí o banco decide. A transação que chega
  depois espera a primeira, falha no insert do pedido (antes de reservar qualquer estoque) e devolve o
  pedido da primeira. Sem lock distribuído e sem estado "em processamento". O teste de concorrência manda 20
  repetições simultâneas da mesma chave e exige um pedido só e o estoque descontado uma vez.
- **Simplificações:** teto técnico de 100 itens por pedido (contra payload abusivo e transação longa, não
  é regra de negócio); sem limite de quantidade por item além do estoque; `productId` repetido é recusado
  em vez de somado; moeda única (BRL).
- **Simplificações da idempotência:** a chave não expira (o draft sugere expiração; aqui ela vive com o
  pedido); o escopo é global, porque não há autenticação (com login, a chave seria por cliente); e um
  checkout que falha (`409`, `422`, `503`) não grava a chave, então repetir com ela executa de novo. Isso é
  seguro porque a falha não deixa efeito: a reserva é tudo ou nada.

## Espelho do ERP: preço e saldo

O ERP é o dono do saldo e do preço. A loja guarda uma cópia na tabela `product_stock`, uma linha por
produto, e o checkout decide só por ela:

| Coluna | Quem escreve | O que é |
|---|---|---|
| `on_hand` | Sync (valor do ERP) e worker (baixa ao faturar) | Saldo físico |
| `reserved` | Loja | Unidades de pedidos aceitos e ainda sem desfecho |
| `unit_price_cents` | Sync | Preço de venda |
| `erp_updated_at` | Sync | `updatedAt` do ERP da última cópia |

O que se pode vender é `on_hand - reserved`. A tabela `product_sync_state` guarda quando foi o último sync
com sucesso: é a idade do espelho inteiro, porque o sync só toca nos produtos que mudaram.

| Momento | `on_hand` | `reserved` |
|---|---|---|
| Checkout aceito | — | `+ n`, só se `on_hand - reserved >= n` |
| Worker fatura (`INVOICED`) | `- n` | `- n` |
| Pedido `FAILED` | — | `- n` |
| Reconciliação ou operação resolvem como `INVOICED` | — | `- n` (o saldo vem no próximo sync) |
| Sync | valor do ERP | não toca |

**Fonte da verdade do estoque:** o ERP é a verdade do saldo físico e do preço; a loja é a verdade só das
reservas dos pedidos que ela aceitou. A loja nunca escreve saldo no ERP: o saldo lá baixa quando o ERP
emite a nota.

| O que acontece fora da loja | Como chega aqui |
|---|---|
| Venda física, troca ou devolução, ajuste manual (item quebrado, inventário) | Mudam o saldo no ERP, que atualiza o `updatedAt` do produto; o sync seguinte copia o valor novo para `on_hand`, em até 1 min |
| O saldo novo ficou abaixo do que a loja já reservou | O sync grava assim mesmo e loga `stock.oversold`; os pedidos a mais viram `FAILED` no faturamento e a reserva é liberada |
| Mudança de preço | Chega no sync seguinte; quem viu o preço antigo recebe `409 PRICE_CHANGED` |
| Produto removido do ERP | Não chega: o sync incremental só vê o que mudou. Full sync periódico é evolução |

**Job de sync** (no worker, a cada `PRODUCT_SYNC_INTERVAL_MS`, 1 min):

- Lê no ERP só os produtos com `updatedAt` a partir do mais recente já espelhado, menos um overlap
  (`PRODUCT_SYNC_OVERLAP_MS`, 1 min), em páginas de `PRODUCT_SYNC_BATCH_SIZE` (100) ordenadas por
  (`updatedAt`, `id`), com timeout por página (`ERP_SYNC_TIMEOUT_MS`, 3 s) e no máximo
  `PRODUCT_SYNC_MAX_PAGES` (20) por ciclo. Sem mudança no ERP, o ciclo é uma leitura vazia.
- Grava saldo e preço num upsert só, e só quando o `updatedAt` do ERP é igual ou mais novo que o guardado.
  Nunca toca em `reserved`. Rodar o mesmo ciclo duas vezes, ou em duas réplicas, não muda nada: não há lock.
- Falha do ERP encerra o ciclo (`products.sync_failed`, `warn`), sem retry em loop; o próximo ciclo
  recomeça do espelho. O que já foi aplicado fica.
- Saldo do ERP abaixo do já reservado: grava assim mesmo e loga `stock.oversold` (`warn`) com os
  produtos. Os pedidos a mais vão virar `FAILED` no faturamento.

**ERP fora:** o checkout segue respondendo `202` com o último preço e saldo copiados. Sem nenhum sync com
sucesso por `ERP_OUTAGE_TOLERANCE_MS` (15 min), ele passa a responder `503 PRICING_UNAVAILABLE`, e o job
loga `products.sync_stalled` (`error`) a cada ciclo. A tolerância conta do último sync com sucesso, por
qualquer causa: vale igual para o worker parado.

**Trade-offs:**

| Escolha | Ganho | Custo | O que limita o dano |
|---|---|---|---|
| Checkout lê preço e saldo do espelho, sem chamar o ERP | Checkout não depende do ERP nem o sobrecarrega; latência de uma transação local | Preço e saldo atrasados por até um intervalo do sync (1 min) | `expectedUnitPriceCents` garante que o cliente paga o que viu; o faturamento confere o saldo no ERP |
| Saldo baixado no ERP só chega no próximo sync | Sem leitura do ERP por pedido | Pedido aceito com `202` pode virar `FAILED` no faturamento (recusa tardia) | Intervalo curto; a reserva é liberada no `FAILED`; alerta `stock.oversold` |
| Com o ERP fora, a loja vende com o último dado | Checkout segue no ar | Vende com preço e saldo antigos | Passou de `ERP_OUTAGE_TOLERANCE_MS` sem sync, o checkout responde `503` |
| Vitrine no cache do ERP e checkout no espelho | A vitrine não precisou mudar | Por até 1 min depois de uma mudança de preço, vitrine e checkout podem divergir: `409 PRICE_CHANGED` | O `409` traz o preço atual do espelho e o cliente tenta de novo |
| Sync incremental pelo `updatedAt` | Lê só o que mudou | Não enxerga produto removido nem mudança gravada com timestamp atrasado além do overlap | Overlap igual ao intervalo; full sync periódico fica como evolução |
| Sync e faturamento sem lock entre si | Nenhum espera o outro | Uma leitura do ERP feita logo antes de uma nota e gravada logo depois deixa `on_hand` acima do real até o ciclo seguinte | O ciclo seguinte corrige; o faturamento rejeita o que não existe |
| Reconciliação e operação não baixam `on_hand` | Sem baixa dupla quando o sync já trouxe o saldo pós-nota | Quando a reconciliação emite a nota na hora, `on_hand` fica acima do real por até um ciclo | O ciclo seguinte corrige |
| `INVOICED` do worker atualiza a linha do produto | Unidade faturada não volta a ser vendável | O faturamento disputa o lock da linha com o checkout do mesmo produto | Transações curtas; a carga abaixo mede com um produto só |
| Checkout depende do worker | Checkout sem chamada ao ERP | Worker parado além da tolerância derruba o checkout mesmo com o ERP saudável | Alertas de idade do sync e `products.sync_stalled` |
| `updatedAt` do ERP como sinal de mudança | Sync barato | Supõe que o ERP real atualiza o `updatedAt` quando o saldo muda | Confirmar no ERP real antes de produção; full sync periódico como evolução |

**Prova:** `test/integration/inventory/mirror-drift.test.ts` (nota e sync se cruzando) e
`test/integration/inventory/stock-concurrency.test.ts` (sync contra 50 reservas, worker contra reconciliação no mesmo
pedido, desfechos simultâneos), este também em PostgreSQL com `TEST_DATABASE_URL`.

### Capacidade

`pnpm load:checkout` dispara checkouts contra uma API no ar, cada um com uma `Idempotency-Key` nova e o
preço da vitrine. Antes da rodada ele ajusta o saldo no ERP simulado e roda um sync, para medir a escrita
(reserva + pedido + outbox) e não o `409 OUT_OF_STOCK`:

```bash
pnpm load:checkout --total 5000 --concurrency 50 --products 1   # --help lista as opções
```

Uma rodada, em 07/12/2026: MacBook com Apple M4 (10 núcleos, 16 GB), uma instância da API no Docker com o
worker dentro dela (queue em memória), PostgreSQL 5432 do compose num banco só dela, `LOG_LEVEL=warn`,
script na mesma máquina.

| Cenário | Requests | Concorrência | req/s | p50 | p95 | p99 | Status |
|---|---|---|---|---|---|---|---|
| 10 produtos | 5.000 | 50 | 1.742 | 26 ms | 44 ms | 55 ms | `202` em todos |
| 1 produto (mesma linha de estoque) | 5.000 | 50 | 1.607 | 29 ms | 44 ms | 57 ms | `202` em todos |
| 10 produtos | 5.000 | 200 | 1.848 | 103 ms | 139 ms | 197 ms | `202` em todos |

Os 15.000 pedidos terminaram `INVOICED`, com `reserved` zerado e o espelho igual ao ERP depois do sync.
Com o log em `info` e a máquina ocupada, a mesma rodada ficou entre 1.000 e 1.300 req/s.

A conta: 10 milhões de pedidos por mês são 3,9 por segundo em média. Mesmo com o pico a 100 vezes a
média (390 por segundo), uma instância tem folga de 4 vezes no pior cenário medido, o de um produto só.
O número é de máquina local, com cliente e banco no mesmo host: serve para mostrar a ordem de grandeza e
que o gargalo não é o ERP, não como garantia de produção.

## Status do pedido (`GET /orders/{orderId}/status`)

O cliente segue o `Location` devolvido pelo checkout:

```bash
curl -i http://localhost:3000/orders/0f8fad5b-d9cb-469f-a165-70867728950e/status
```

```http
HTTP/1.1 200 OK
Cache-Control: no-store
Retry-After: 2

{"data":{"orderId":"0f8fad5b-d9cb-469f-a165-70867728950e","status":"PENDING","paymentStatus":null,
 "totalCents":11980,"currency":"BRL","createdAt":"2026-12-06T12:00:00.000Z"},"meta":{"requestId":"..."}}
```

| Status | Significado | Final |
|---|---|---|
| `PENDING` | Estoque reservado, aguardando pagamento e faturamento | Não |
| `INVOICED` | Faturado no ERP | Sim |
| `RECONCILING` | O ERP não respondeu no prazo; o resultado está sendo confirmado (timeout não é falha) | Não |
| `FAILED` | O ERP recusou o faturamento; o estoque é liberado | Sim |

O `paymentStatus` anda à parte do status do pedido, porque ainda muda depois que o pedido chega a um
status final:

| `paymentStatus` | Significado |
|---|---|
| `null` | Pagamento ainda não autorizado |
| `AUTHORIZED` | Valor reservado no gateway, sem cobrança |
| `CAPTURED` | Cobrado, depois do pedido `INVOICED` |
| `CANCELLED` | Autorização desfeita, depois do pedido `FAILED` |

- **Polling:** enquanto o status não é final, a resposta traz `Retry-After: 2`, o intervalo sugerido para
  consultar de novo. Status final não traz o header.
- **Sem cache:** `Cache-Control: no-store`, porque o status muda com o tempo.
- **Erros:** `404 ORDER_NOT_FOUND` para pedido inexistente; `422 VALIDATION_ERROR` para `orderId` fora do
  formato UUID (também evita mandar ao banco um valor que a coluna `uuid` recusaria).
- **Simplificação:** não há autenticação, então quem tem o `orderId` consulta o pedido. O id é um UUID
  aleatório, que não dá para adivinhar; com login, a rota checaria o dono do pedido.

## Pagamento

O desafio dispensa pagamento real, então o gateway (`PaymentGateway`, em `src/infra/payment/`) é um fake
que sempre aprova. Ele mostra onde o pagamento fica: entre a reserva e o faturamento, num worker próprio.

- **Autorização** (`AuthorizePaymentUseCase`): consome `order.placed`, chama `authorize` com timeout
  (`PAYMENT_TIMEOUT_MS`) e grava, numa transação só, `payment_status = AUTHORIZED`, o `payment_id` e o
  evento `order.paid` no outbox. O faturamento consome `order.paid`: nunca vê pedido sem pagamento.
- **Idempotência:** o gateway deduplica pelo `orderId`, então a autorização não precisa de claim. Timeout ou
  erro não decide nada: a mensagem volta para a queue e o retry repete a chamada
  (`payment.authorize_uncertain`).
- **Captura e cancelamento** (`SettlePaymentsUseCase`): a cada `PAYMENT_SETTLEMENT_INTERVAL_MS` (10 s), um
  job lê os pagamentos `AUTHORIZED` de pedidos com status final. `INVOICED`: `capture`. `FAILED`: `cancel`.
  É por timer, e não por evento, porque o pedido chega ao desfecho por três caminhos (faturamento,
  reconciliação e resolução manual).
- **Pedido `RECONCILING`:** o pagamento espera `AUTHORIZED` até a reconciliação decidir.

### Uma compra, passo a passo

![Os 18 passos de uma compra: checkout na request, depois os workers de pagamento, faturamento e captura](img/fluxo-do-pedido.png)

Fonte do desenho: [`diagramas/order-flow.html`](diagramas/order-flow.html).

## Outbox: o evento do pedido

O faturamento no ERP é assíncrono: o checkout responde `202` e um worker fatura depois. O problema é
avisar esse worker sem perder nem inventar pedido:

- **Publicar na fila antes de gravar o pedido:** se a transação falhar depois (sem estoque, queda do
  banco), o worker fatura um pedido que não existe.
- **Publicar depois de gravar:** se o processo cair entre o commit e a publicação, ou a fila estiver fora,
  o pedido fica `PENDING` para sempre, com o estoque reservado e sem faturamento.

Nenhum dos dois. O checkout grava o evento `order.placed` na tabela `outbox_events` **na mesma transação**
que reserva o estoque e cria o pedido: os dois são gravados juntos ou nenhum é. Um relay separado faz o
claim dos eventos pendentes, publica na fila fora de transação e marca `published_at` nos confirmados. Se
cair no meio, publica de novo, por isso os consumers são idempotentes: o pagamento e o faturamento só agem
uma vez por pedido. O `order.paid`, que o worker de pagamento grava junto com a autorização, segue o mesmo
caminho e tem os mesmos campos mais o `paymentId`. Eventos publicados há mais de 7 dias são apagados por um job de limpeza
(ver [Fila e worker](fila-e-worker.md)).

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
