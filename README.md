# case-cell-shop

Solução da **Parte 1.B** do desafio técnico sênior da CaseCellShop: um serviço backend que fica entre a loja
virtual e o ERP. Ele entrega a vitrine com cache, aceita compras sem vender além do estoque e fatura no ERP
em segundo plano, tolerando lentidão e queda do ERP.

O ERP é simulado (fake em memória, com falhas que podem ser ligadas). Não há autenticação, pagamento nem
front-end.

## Rodar e testar em 1 minuto

Precisa só de Docker.

```bash
make up-lite      # API + PostgreSQL; cache e fila em memória
# ou
make up-all       # tudo: API, worker, PostgreSQL, Redis, RabbitMQ e Grafana
# ou
make up-all-slow  # o up-all com os jobs mais lentos e log em debug, para acompanhar cada status

make down         # derruba os containers quando terminar
```

A API sobe em http://localhost:3000, e o contrato OpenAPI interativo fica em http://localhost:3000/docs.

```bash
# 1. vitrine (com cache)
curl 'localhost:3000/products?limit=2'

# 2. compra: responde 202 com orderId e status PENDING
curl -i -X POST localhost:3000/checkout -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"items":[{"productId":"produto_estoque_alto","quantity":1,"expectedUnitPriceCents":4990}]}'

# 3. acompanhamento: PENDING → INVOICED em cerca de 1 s (pagamento simulado, depois a nota)
curl localhost:3000/orders/<orderId>/status
```

Com o `make up-all-slow`, o relay do outbox roda a cada 10 s: o pedido fica `PENDING`, com `Retry-After`,
por até 10 s antes de virar `INVOICED`. Os cenários de teste manual, com ERP lento, fora do ar e
reconciliação, estão em [`http/orders-flow.http`](http/orders-flow.http).

Testes: `pnpm test` (com Node 26); `pnpm test:coverage` mostra a cobertura.

## Como funciona

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/arquitetura-dark.png">
    <img src="docs/img/arquitetura-light.png" width="880"
         alt="O cliente compra pela API, que reserva o estoque no PostgreSQL; no worker, o relay publica o pedido no RabbitMQ, o pagamento autoriza no gateway e o faturamento emite a nota no ERP; reconciliação e sync falam com o ERP e o PostgreSQL; a limpeza apaga eventos antigos do outbox">
  </picture>
</p>

1. A **API** responde a compra na hora (`202`), sem esperar o ERP: reserva o estoque e grava o pedido no
   PostgreSQL da loja.
2. O **worker** autoriza o pagamento (simulado) e depois fatura no ERP, em segundo plano e com retry, e
   atualiza o status do pedido. Passo a passo em [`docs/checkout.md`](docs/checkout.md#uma-compra-passo-a-passo).
3. Preço e saldo vêm de uma **cópia do ERP** no PostgreSQL, atualizada a cada 1 min. Assim o checkout não
   depende do ERP para vender.

## Checklist do desafio

| O que o desafio pede | Como foi feito | Onde ver |
|---|---|---|
| `GET /products` com cache e TTL | Cache de 10 s (Redis ou memória). Vencido, responde o dado antigo e atualiza em segundo plano; 20 requests simultâneas viram 1 chamada ao ERP; com o ERP fora, segue servindo o último dado | `test/integration/products/list-products.test.ts` |
| `POST /checkout` → `202` com `orderId`/status | Reserva o estoque e grava o pedido numa transação; responde `202` sem chamar o ERP | `test/integration/orders/checkout.test.ts` |
| `GET /orders/{orderId}/status` | `PENDING` → `INVOICED`, ou `RECONCILING`/`FAILED` | `test/integration/orders/order-status.test.ts` |
| OpenAPI com schemas de sucesso e erro | Gerado dos mesmos schemas que validam a request; erros no formato Problem Details (RFC 9457) | http://localhost:3000/docs |
| Logs com `correlationId`/`requestId` e `orderId` | Logs JSON; o `correlationId` da request segue até o worker | `test/integration/http/request-logger.test.ts` |
| Métricas de cache e checkout/fila | `catalog.cache.lookups` (hit/miss), `checkout.results`, `queue.messages`, `queue.depth`, `erp.client.duration` | `GET /metrics`, painel no Grafana |
| Trace ligando request, cache, repositório e worker | OpenTelemetry: um trace só, do checkout até a chamada ao ERP no worker | `test/integration/orders/order-trace.test.ts` |
| Dashboard, alerta ou runbook | Os três, na seção abaixo | [Observabilidade](#observabilidade) |
| Sem venda além do estoque | `UPDATE` condicional (`só reserva se sobra estoque`) dentro da transação | 50 compras simultâneas para 5 unidades: `checkout-concurrency.test.ts` |
| Idempotência e worker simulando o ERP | Header `Idempotency-Key` obrigatório; o worker e o faturamento também ignoram repetições | 20 retries simultâneos com a mesma chave criam 1 pedido: `checkout-concurrency.test.ts` |
| Testes de regra, cache e concorrência | 543 testes, com concorrência real; **93%** de cobertura | `pnpm test:coverage` |
| Decisões, trade-offs, limitações, como rodar e IA | Seções abaixo | — |

## Decisões e trade-offs

- **O checkout não chama o ERP.** Lê preço e saldo da cópia local, atualizada a cada 1 min.
  *Ganho:* vende mesmo com o ERP lento ou fora. *Custo:* preço e saldo podem estar até 1 min atrasados.
  Se o preço mudou, o checkout responde `409 PRICE_CHANGED`; se o ERP não tem mais o item, o pedido vira
  `FAILED` no faturamento e o estoque é devolvido.
- **Pedido e evento gravados juntos.** O evento "pedido criado" vai numa tabela (outbox) na mesma
  transação do pedido, e o worker publica na fila depois. *Ganho:* nunca existe pedido sem mensagem nem
  mensagem sem pedido, e o checkout responde mesmo com a fila lenta ou fora. *Custo:* a mensagem pode
  chegar duas vezes, então o worker precisa ignorar repetidas; e com a fila lenta o pedido fica mais tempo
  em `PENDING`, com o estoque reservado.
- **Timeout do ERP não é falha.** Se o ERP não respondeu, a nota pode ter saído. O pedido vai para
  `RECONCILING`, e um job consulta o ERP antes de tentar faturar de novo. *Ganho:* não cancela venda
  faturada nem emite nota duplicada. *Custo:* o desfecho demora mais.
- **Vitrine pode mostrar preço até 10 s antigo.** *Ganho:* latência baixa e o ERP protegido de picos.
  *Custo:* o cliente pode ver um preço que mudou há segundos; o checkout confere antes de aceitar.
- **Retry só na fila.** Backoff exponencial e, depois de 5 tentativas, a mensagem vai para a DLQ. Nenhuma
  request HTTP fica presa em retry.

## Simplificações e limitações

- **ERP fake** em memória, com falhas simuláveis pelas rotas `/devtools` (lentidão, timeout, erro).
- **Sem autenticação:** a `Idempotency-Key` vale para todos os clientes e não expira.
- **Pagamento simulado, só o caminho de sucesso:** o desafio dispensa pagamento real, então o gateway é
  um stub que sempre aprova. Ele existe para mostrar onde o pagamento fica no desenho: um worker
  autoriza antes do faturamento, captura quando a nota sai e cancela a autorização se o ERP rejeitar o
  pedido. Recusa do cartão e falhas do gateway não são simuladas, e os dados de `payment` no checkout
  são ilustrativos: não são validados nem gravados
  (ver [respostas conceituais](docs/respostas-conceituais.md#onde-entra-o-pagamento)).
- **Sem Pix nem boleto:** o desenho de pagamento considera só cartão, que responde na hora. Pix e boleto
  são pagos depois, ou nunca: exigiriam webhook do gateway e reserva com prazo, e não estão previstos.
- **Fila em memória** no `make up-lite`: se o processo cair, a mensagem se perde. No `make up-all`
  (RabbitMQ) ela é durável.
- **Nota duplicada:** o ERP fake não deduplica pela referência do pedido; a espera de 30 s antes de
  reconciliar reduz, mas não elimina, o risco.
- **Uma fila para pagamento e faturamento:** os dois eventos passam pela mesma fila e dividem o mesmo
  limite de mensagens simultâneas. Se o ERP ficar lento, as notas seguram as vagas e as autorizações
  esperam atrás delas. Uma fila por worker daria a cada serviço externo o seu limite.
- **Ritmo do worker fixo:** cada réplica fatura até 5 pedidos por vez, o que limita a carga no ERP. Mas
  o limite não diminui quando o ERP fica lento nem para as chamadas quando ele cai: faltam circuit breaker
  e um teto global de chamadas
  (ver [respostas conceituais](docs/respostas-conceituais.md#ritmo-do-worker-quando-o-erp-fica-lento)).
- **Com mais tempo:** sync completo do catálogo para pegar produtos removidos, e worker separado em
  serviços para escalar só o faturamento.

## Observabilidade

O Grafana local faz o papel do Datadog. Com `make up-all`, o painel **CaseCellShop**
(http://localhost:3001) mostra requests, checkout, cache, ERP e fila.

![Painel CaseCellShop](docs/img/dashboard-visao-geral.png)

**Alerta "Pedido sem desfecho"** (Log Monitor do Datadog): dispara quando a reconciliação desistiu de um
pedido depois de 5 tentativas.

```
logs("@event:order.reconciliation_exhausted").rollup("count").last("5m") > 0
```

**Runbook:**

1. **Confirmar:** `GET /devtools/ops/orders/stuck` lista os pedidos parados.
2. **Investigar:** no Grafana, buscar os logs pelo `orderId`; o link do trace mostra o caminho até o ERP.
3. **Resolver:** se o ERP voltou, `POST /devtools/ops/orders/<id>/reconciliation/restart`; se não, conferir
   a nota no ERP e fechar o pedido com `POST /devtools/ops/orders/<id>/resolve`.
4. **Verificar:** o status do pedido é final e `orders_reconciling` volta a 0.

## Uso de IA

Usei o Claude Code em passos pequenos, sempre com a minha aprovação:
especificação do passo → testes → implementação, com um commit revisado por fatia. O
[PROMPTS.md](PROMPTS.md) lista cada passo, os commits e onde a IA errou ou foi corrigida.

## Stack

Node.js 26 + TypeScript · Hono + OpenAPI (zod) · PostgreSQL + Drizzle · Redis · RabbitMQ ·
OpenTelemetry + pino · vitest. Sem Docker, banco, cache e fila rodam em memória.
