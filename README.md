# case-cell-shop

Backend da **CaseCellShop** (desafio técnico sênior). É uma camada da loja na frente do ERP: vitrine com
cache, checkout sem venda além do estoque e faturamento assíncrono com retry, DLQ e reconciliação.

## Rodar

Escolha um:

| Comando | O que sobe | Precisa de |
|---|---|---|
| `make up-lite` | API + PostgreSQL no Docker, com cache e fila em memória | Docker |
| `make up-all` | Tudo no Docker: API, worker, PostgreSQL, Redis, RabbitMQ e Grafana | Docker |

Nenhum dos dois precisa de Node na máquina, e os dois já aplicam a seed. Para rodar com Node (modo watch),
veja [docs/rodar.md](docs/rodar.md). A API sobe em **http://localhost:3000**, e a documentação
interativa fica em **http://localhost:3000/docs**. `make down` derruba os containers.

No `make up-all` também sobem o Grafana (http://localhost:3001), o RabbitMQ (http://localhost:15672,
`guest`/`guest`) e o Prometheus (http://localhost:9090).

## Testar em 1 minuto

```bash
curl 'localhost:3000/products?limit=2'

curl -i -X POST localhost:3000/checkout -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"items":[{"productId":"produto_estoque_alto","quantity":1,"expectedUnitPriceCents":4990}]}'

curl localhost:3000/orders/<orderId>/status   # PENDING → INVOICED em menos de 1 s
```

Também há roteiros prontos para o REST Client do VS Code em [`http/`](http/).

## Arquitetura

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/arquitetura-dark.png">
    <img src="docs/img/arquitetura-light.png" width="880"
         alt="Visão geral em 7 passos: o cliente compra pela API, que reserva o estoque no PostgreSQL; no worker, o relay publica o outbox no RabbitMQ e o faturamento emite a nota no ERP; reconciliação e sync do espelho falam com o ERP e o PostgreSQL; a limpeza do outbox aparece como prevista">
  </picture>
</p>

Outras versões: [vertical, para celular](https://raw.githubusercontent.com/RicardoFredes/diagrams/main/case-cell-shop/overview.svg)
e [arquitetura detalhada](https://raw.githubusercontent.com/RicardoFredes/diagrams/main/case-cell-shop/architecture.svg),
com rotas, use cases, tabelas e fluxos de retry e reconciliação. O fonte dos diagramas (D2) fica em
[RicardoFredes/diagrams](https://github.com/RicardoFredes/diagrams/tree/main/case-cell-shop).

## Stack

| Peça | Por quê |
|---|---|
| Node.js 26 + TypeScript estrito | Stack preferencial do desafio |
| Hono + `@hono/zod-openapi` | Framework HTTP equivalente ao Express e ao Fastify, mas feito sobre Web Standards para rodar em qualquer runtime (Node, Deno, Bun) e escrito em TypeScript, com tipos de ponta a ponta. O contrato OpenAPI sai do mesmo schema zod que valida a request; erros em Problem Details (RFC 9457) |
| PostgreSQL + Drizzle | Banco próprio da loja: reserva atômica de estoque e outbox na mesma transação. Sem Docker, PGlite (PostgreSQL em memória) |
| Redis | Cache da vitrine compartilhado entre instâncias. Sem ele, cache em memória |
| RabbitMQ | Fila durável: a mensagem só sai depois do ack. Sem ele, fila em memória |
| OpenTelemetry + pino | Métricas, traces e logs JSON; o Grafana local faz o papel do Datadog |
| vitest + biome | Testes de unidade e integração (com concorrência real); lint e formatação |

## Decisões principais

- **Cache da vitrine:** stale-while-revalidate, single-flight contra cache stampede e fallback para o dado
  stale quando o ERP cai. Estoque e preço do checkout nunca vêm do cache. → [vitrine](docs/vitrine.md)
- **Espelho do ERP:** o ERP é o dono do saldo e do preço. Um job do worker copia para o PostgreSQL da loja
  só o que mudou (a cada 1 min, pelo `updatedAt`), e o checkout lê dali, sem chamar o ERP: segue vendendo
  com o ERP fora e sustenta cerca de 1.600 checkouts por segundo numa instância.
  → [checkout](docs/checkout.md#espelho-do-erp-preço-e-saldo)
- **Sem overselling:** `UPDATE ... SET reserved = reserved + n WHERE on_hand - reserved >= n` numa
  transação, provado com 50 compras simultâneas para 5 unidades. → [checkout](docs/checkout.md)
- **Idempotência:** `Idempotency-Key` obrigatória no checkout; consumer e faturamento também são
  idempotentes. → [checkout](docs/checkout.md)
- **Sem pedido nem mensagem fantasma:** o evento vai para um outbox na mesma transação do pedido.
  → [outbox](docs/checkout.md#outbox-o-evento-do-pedido)
- **Resiliência:** timeout em todo I/O externo, retry com backoff e jitter só na fila, e DLQ. Timeout do
  ERP vira `RECONCILING`, nunca `FAILED`, e a reconciliação confere a nota antes de faturar de novo.
  → [fila e worker](docs/fila-e-worker.md)
- **Observabilidade:** logs com `requestId`, `correlationId` e `orderId`; métricas de cache, checkout,
  fila e ERP; um trace só do checkout até o ERP. Dashboard e alertas prontos.
  → [observabilidade](docs/observabilidade.md), [operação e runbook](docs/operacao.md)

## Trade-offs, limitações e evoluções

**Trade-offs aceitos:**

| Escolha | Ganho | Custo |
|---|---|---|
| Vitrine com stale-while-revalidate | Latência baixa e ERP protegido; com o ERP fora, a vitrine segue no ar | Preço alterado leva até 10 s para aparecer; o checkout compara com o preço que o cliente viu e responde `409 PRICE_CHANGED` |
| Checkout lê preço e saldo do espelho, sem chamar o ERP | Checkout não depende do ERP nem o sobrecarrega; latência de uma transação local | Preço e saldo atrasados por até 1 min (intervalo do sync); vitrine e checkout podem divergir nesse minuto (`409 PRICE_CHANGED`) |
| Saldo baixado no ERP só chega no próximo sync | Sem leitura do ERP por pedido | Um pedido aceito com `202` pode virar `FAILED` no faturamento; a reserva é liberada e o log `stock.oversold` avisa |
| Com o ERP fora, a loja vende com o último dado | Checkout segue no ar | Vende com preço e saldo antigos por até 15 min (`ERP_OUTAGE_TOLERANCE_MS`); depois disso responde `503` |
| Checkout depende do job de sync | Checkout sem chamada ao ERP | Worker parado por mais de 15 min derruba o checkout (`503`) mesmo com o ERP saudável; alerta `products.sync_stalled` |
| Sync incremental pelo `updatedAt`, sem lock com o faturamento | Lê só o que mudou | Não enxerga produto removido; o saldo da loja pode ficar acima do real por até um ciclo, e o faturamento rejeita o que não existe |
| Outbox na transação do pedido | Sem pedido nem mensagem fantasma | Entrega at-least-once: o consumer e o faturamento precisam ser idempotentes |
| Timeout do ERP vira `RECONCILING` | Nunca cancela uma venda que pode ter sido faturada | O desfecho atrasa até a reconciliação; se o ERP fica fora por muito tempo, alguém resolve à mão |

**Limitações:**
- **Nota duplicada:** o ERP não deduplica pela referência externa. A janela de 30 s antes de reconciliar
  reduz o risco, mas uma nota emitida pelo ERP depois disso ainda pode duplicar.
- **Fila em memória** (`make up-lite`, `make dev` e `pnpm dev`): o worker roda dentro da API e uma mensagem publicada se
  perde se o processo cair. Com RabbitMQ (`make up-all`), a fila é durável.
- **Concorrência no PGlite:** ele atende uma conexão por vez. A prova real de concorrência roda em
  PostgreSQL (`TEST_DATABASE_URL`).
- **Simplificações do desafio:** o ERP é um fake em memória, com falhas simuláveis pelas rotas
  `/devtools`. Não há autenticação, pagamento nem front-end. Sem login, a `Idempotency-Key` tem escopo
  global e não expira, e as rotas de operação ficam em `/devtools`, sem trilha de auditoria por usuário.

**Evoluções** (com rascunho de prompt, não implementadas; ver [PROMPTS.md](PROMPTS.md)):
- **Sync do catálogo pelo `updatedAt` do ERP:** o cache seria atualizado só quando algo muda, com TTL
  longo, em vez de a vitrine consultar o ERP a cada 10 s por página.
- **Papéis do worker:** relay e consumer em serviços separados no compose, escalando só o faturamento.
- **Safety stock:** vender só até `on_hand - reserved - margem`, para absorver o saldo que o ERP baixou
  e o sync ainda não trouxe.
- **Full sync periódico:** reler o catálogo inteiro de tempos em tempos, para pegar o que o sync
  incremental não enxerga (mudança gravada com timestamp atrasado).
- **Remoção de produto:** hoje um produto apagado no ERP continua no espelho; o full sync marcaria a
  linha como fora de venda.
- **Limpeza do outbox:** hoje o evento publicado só ganha `published_at` e a linha fica para sempre, então
  a tabela cresce com cada pedido. Falta um worker que apague, em batches, os eventos publicados há mais
  de 7 dias (período de retenção); ele já aparece como previsto no diagrama de arquitetura.

## Dashboard, alerta e runbook

O Grafana local faz o papel do Datadog. Com `make up-all`, o painel **CaseCellShop** (http://localhost:3001)
mostra HTTP, checkout, hit ratio do cache, ERP, fila e reconciliação, e 8 alertas já vêm configurados.
Abaixo, um deles completo; os outros estão em [operação](docs/operacao.md#alertas-sugeridos).

![Painel CaseCellShop: requests, erros, latência, checkout por desfecho e cache da vitrine](docs/img/dashboard-visao-geral.png)

**Alerta "Pedido sem desfecho"** (Log Monitor do Datadog):

```
logs("@event:order.reconciliation_exhausted").index("*").rollup("count").last("5m") > 0
```

A reconciliação automática resolve sozinha os pedidos incertos: consulta a nota no ERP e fatura ou devolve
o estoque. Este alerta só dispara no que sobra: o ERP não respondeu nem à consulta em 5 tentativas, e o
sistema não decide sozinho para não gerar nota duplicada nem cancelar uma venda faturada. O pedido fica
`RECONCILING`, com o estoque reservado, até alguém conferir no ERP.

No print abaixo, com o ERP perdendo 12% das respostas de faturamento, até 30 pedidos ficaram incertos ao
mesmo tempo e a reconciliação zerou todos sozinha, sem disparar o alerta:

![Faturamento incerto, reconciliação por desfecho e pedidos em RECONCILING voltando a zero](docs/img/dashboard-reconciliacao.png)

**Runbook:**

1. **Confirmar:** `GET /devtools/ops/orders/stuck` lista os pedidos parados.
2. **Investigar:** no Grafana, Explore > Loki com `{service_name="case-cell-shop"} | orderId="<id>"`.
   O link **Trace** de uma linha abre o caminho inteiro, do checkout ao ERP.

   ![Logs de um pedido no Loki: criado, recebido pelo worker, faturamento incerto e reconciliado](docs/img/runbook-logs-do-pedido.png)
3. **Decidir, conforme o ERP:**
   - o ERP voltou: `POST /devtools/ops/orders/<id>/reconciliation/restart`. O job consulta a nota antes
     de faturar, então não fatura duas vezes;
   - a nota existe no ERP: `POST /devtools/ops/orders/<id>/resolve` com
     `{"status":"INVOICED","invoiceId":"..."}`;
   - a nota não existe e o pedido não deve seguir: o mesmo `resolve`, com `{"status":"FAILED","note":"..."}`.
     Isso devolve o estoque.
4. **Verificar:** o status do pedido é final, e `orders_reconciling` volta a 0 no painel.

Toda ação loga `ops.action` (`warn`) com a ação, o alvo e a nota. Os exemplos prontos estão em
[`http/ops.http`](http/ops.http).

## Uso de IA

Construí o projeto com o Claude Code de forma iterativa: cada passo só avança com a minha revisão e
aprovação explícita.

1. **Prompt aprovado:** o passo começa por uma especificação em [`prompts/`](prompts/). A IA revisa e
   aponta riscos; nenhum código sai antes de eu aprovar.
2. **Testes aprovados:** a IA escreve os testes comentados; a implementação só começa depois da minha
   revisão.
3. **Commit a commit:** a implementação vem em fatias, cada uma num commit atômico com typecheck, lint e
   testes passando. A IA para a cada commit para eu revisar.
4. **Registro honesto:** o [PROMPTS.md](PROMPTS.md) lista os passos, os commits de cada um e onde a IA
   errou, foi corrigida ou mudou uma decisão.

O contexto fixo está no [`AGENTS.md`](AGENTS.md) (arquitetura e regras de ouro) e em skills que criei para
este desafio, em [`.claude/skills/`](.claude/skills/). Elas usam o formato aberto Agent Skills e valem para
qualquer agente:

| Skill | Para quê |
|---|---|
| `step-prompt` | Escrever, revisar e fechar o prompt de cada passo, com as seções padrão e a linha no `PROMPTS.md` |
| `backend-feature` | Criar ou mudar endpoint, caso de uso, worker ou infraestrutura respeitando módulos, fronteiras, timeout, idempotência e observabilidade |
| `testing` | Escrever testes com `makeSut`, Arrange-Act-Assert e casos de erro antes do caminho feliz |
| `commit` | Commits atômicos em Conventional Commits, em português |

## Testes

```bash
pnpm test                                  # unidade + integração
TEST_DATABASE_URL=<postgres> pnpm test     # também a concorrência em PostgreSQL real
```

## Mais detalhes

- [Rodar e comandos](docs/rodar.md): todos os modos, rotas e comandos do Makefile
- [Vitrine](docs/vitrine.md), [Checkout](docs/checkout.md), [Fila e worker](docs/fila-e-worker.md),
  [Observabilidade](docs/observabilidade.md) e [Operação](docs/operacao.md)
- [PROMPTS.md](PROMPTS.md): índice dos prompts de cada passo, com commits e observações
