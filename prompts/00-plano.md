# 00 - Plano de Implementação

Roteiro dos prompts, na ordem de escrita. Cada linha vira um `prompts/NN-assunto.md` revisado antes de
qualquer código, e cada passo fecha com testes, typecheck, lint e commits atômicos. Um passo só usa o que
os anteriores já entregaram: nenhum salto.

## 1. Princípio: implementação em memória primeiro, real depois

Toda dependência externa (cache, fila, ERP, relógio) entra em **dois tempos**:

1. **Passo funcional:** a regra nasce com uma implementação **em memória**, simples e determinística.
   O sistema inteiro roda e é testado sem Docker.
2. **Passo de troca:** a implementação **real** (Redis, RabbitMQ, ERP HTTP) entra depois, em passo
   próprio, sem tocar em caso de uso, rota ou teste de regra de negócio.

### Como a troca fica fácil e com pouco espaço para erro

- **Uma porta por dependência**, declarada como `type` no lugar de quem usa (ex.: `Cache`, `Queue`,
  `ErpClient`, `Clock`). Só existe porta onde há duas implementações reais; nada de interface "para o futuro".
- **Implementações lado a lado** em `src/infra/<dependência>/`: `memory-<x>.ts` e `redis-<x>.ts` (ou
  `rabbitmq-`, `http-`). Uma `factory.ts` por dependência escolhe a implementação pela config.
- **Escolha explícita por variável**, validada no boot em `config.ts`:

  | Variável | Valores | Padrão | Exige |
  |---|---|---|---|
  | `DATABASE_URL` | ausente → PGlite em memória; presente → PostgreSQL | ausente | — |
  | `CACHE_DRIVER` | `memory` \| `redis` | `memory` | `REDIS_URL` se `redis` |
  | `QUEUE_DRIVER` | `memory` \| `rabbitmq` | `memory` | `RABBITMQ_URL` se `rabbitmq` |
  | `ERP_DRIVER` | `fake` \| `http` | `fake` | `ERP_BASE_URL` se `http` |

  Combinação inválida (ex.: `CACHE_DRIVER=redis` sem `REDIS_URL`) **derruba o boot** com mensagem clara,
  em vez de cair silenciosamente na memória.
- **Mesma suíte de contrato para as duas implementações** (`describe.each`): o teste que prova o
  comportamento do `MemoryCache` roda igual contra o `RedisCache`. A suíte real é pulada quando a URL não
  está definida, então `pnpm test` continua rodando sem Docker.
- **Só o composition root (`app.ts`/`server.ts`) chama as factories.** Trocar de driver é mudar uma
  variável de ambiente; nenhum outro arquivo muda.
- `make dev` roda tudo em memória; `make up` (compose) liga as implementações reais.

### Banco: uma implementação, dois drivers

O banco **não** ganha repositório em memória separado: o repositório Drizzle é um só, e o "em memória" é
o PGlite (já decidido no prompt 01). Isso evita manter duas versões da reserva atômica de estoque, que é
justamente a regra mais delicada. Testes de concorrência rodam também contra PostgreSQL real
(`TEST_DATABASE_URL`), porque o PGlite serializa conexões.

## 2. Roteiro de prompts

Legenda: **[mem]** implementação em memória, **[real]** troca pela implementação real.

### Fase A: fundação (em andamento)

| # | Prompt | Entrega | Status |
|---|---|---|---|
| 01 | Setup e arquitetura base | Estrutura, logger, Docker, fronteiras entre camadas | Em andamento |
| 02 | Infraestrutura de banco | `createDatabase` (PGlite/Postgres), migrations, `/ready`, `db:studio` | Testes escritos |
| 03 | Contratos HTTP | Envelopes, paginação, `202` + `Location`, Problem Details | Aprovado |
| 04 | Observabilidade base | OpenTelemetry (spans) + métricas Prometheus (`/metrics`) e helpers para os módulos | Rascunho |

Observabilidade vem antes dos módulos porque a regra 6 do `AGENTS.md` diz que fluxo novo nasce
observável: cada módulo já entra com métricas e spans, sem ser revisitado depois.

### Fase B: vitrine (problema 01)

| # | Prompt | Entrega |
|---|---|---|
| 05 | Catálogo sem cache | Tabela `products` (preço, estoque disponível) + seed no banco da loja, como espelho do ERP; `GET /products` paginado lendo do banco. Baseline de latência. |
| 06 | Cache em memória **[mem]** | Porta `Cache` + `MemoryCache` + `Clock`; cache-aside com TTL; métricas `cache_hit/miss`. |
| 07 | Cache resiliente | Stale-while-revalidate, single-flight (anti-stampede), jitter no TTL, fallback para o dado stale quando a fonte falha, idade do dado na resposta. Invalidação só por TTL (curto para disponibilidade). |
| 08 | Cache Redis **[real]** | `RedisCache` (ioredis, com timeout) + `CACHE_DRIVER` + suíte de contrato compartilhada. Se o Redis cair, a vitrine lê direto da fonte (cache é dica). |

### Fase C: checkout (problema 02)

| # | Prompt | Entrega |
|---|---|---|
| 09 | Reserva atômica | Tabelas `orders`/`order_items`; `POST /checkout` reserva com `UPDATE ... WHERE available >= qty` numa transação, preço lido da fonte e `202 PENDING`. Teste com N compras concorrentes (PGlite e Postgres). |
| 10 | Idempotência | `Idempotency-Key` obrigatório; mesma chave e mesmo payload devolvem o mesmo pedido; chave com payload diferente → `409`; duplo clique concorrente cria um único pedido. |
| 11 | Status do pedido | `GET /orders/{orderId}/status` com `404` em Problem Details. Fecha o ciclo síncrono do desafio. |
| 12 | Outbox | Tabela `outbox` gravada **na mesma transação** do pedido (sem pedido fantasma nem mensagem fantasma). Nada consome ainda. |

### Fase D: faturamento assíncrono (problema 03)

| # | Prompt | Entrega |
|---|---|---|
| 13 | Fila e worker em memória **[mem]** | Porta `Queue` + `MemoryQueue`; relay do outbox → fila; worker consome, valida a mensagem e restaura o `correlationId`. |
| 14 | ERP fake **[mem]** | Porta `ErpClient` + `FakeErp` (latência, taxa de falha e timeout configuráveis; idempotente por `orderId`). Worker fatura com timeout: `PENDING → INVOICED`. |
| 15 | Retry e DLQ | Backoff exponencial com jitter, máximo de tentativas, DLQ; erro permanente → `FAILED` e liberação do estoque reservado. |
| 16 | Timeout e reconciliação | Timeout → `RECONCILING` (nunca `FAILED` direto); job consulta o ERP por `orderId` e decide entre `INVOICED` e novo envio. |
| 17 | Fila RabbitMQ **[real]** | `RabbitMqQueue` (DLQ nativa) + `QUEUE_DRIVER` + suíte de contrato compartilhada. |
### Fase E: entrega

| # | Prompt | Entrega |
|---|---|---|
| 18 | Operação | Dashboard, alertas, SLOs e runbook (Datadog ou equivalente) no README; checklist do desafio revisado. |
| 19 | Respostas conceituais | Parte 1.A (perguntas 1 a 5) em `docs/respostas.md`, ligando cada resposta ao código que a demonstra. |

### Fase F: evoluções, se sobrar tempo

Ficam fora do escopo obrigatório e entram só depois da entrega completa, cada uma em prompt próprio.

| # | Prompt | Entrega |
|---|---|---|
| 20 | ERP HTTP **[real]** | `HttpErpClient` + servidor `erp-sim` no compose simulando latência e falhas. Mostra o timeout HTTP real. |
| 21 | Catálogo vindo do ERP | Sincronização ERP → banco da loja (job periódico ou por evento), substituindo o seed do passo 05. |

## 3. Por que esta ordem

- **Contrato e observabilidade antes dos módulos:** todo endpoint já nasce com envelope, erros e métricas.
- **Vitrine antes do checkout:** o cache é independente e exercita o padrão memória → real (passos
  06–08) num lugar de baixo risco, antes de aplicá-lo à fila e ao ERP.
- **Checkout síncrono completo (09–11) antes do assíncrono:** o desafio já fica demonstrável no passo 11,
  e o outbox (12) é o único elo entre as duas metades.
- **Implementação real sempre no fim da sua fase:** se o tempo acabar, o que falta é só a troca de
  driver, nunca a regra.
- **Evoluções por último:** nada da fase F é pré-requisito de outro passo.

## 4. Decisões tomadas

1. **Observabilidade no passo 04**, antes dos módulos.
2. **Catálogo no banco da loja** (seed como espelho do ERP), por ser o mais simples. A sincronização com
   o ERP fica para a fase F e aparece na arquitetura de 30–90 dias.
3. **Cache invalidado só por TTL**, curto para a disponibilidade. O desafio não oferece eventos de
   mudança vindos do ERP, e o checkout nunca decide pelo cache (estoque vem da reserva atômica), então
   um dado levemente velho na vitrine não causa venda além do estoque. O `NN-eventbus` fica sem uso no
   plano.
4. **ERP HTTP para o fim**, na fase F, se sobrar tempo.
