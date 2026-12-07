# 26 - Espelho de estoque e preço do ERP

## Objetivo
Hoje o estoque vive só em `product_stock.available`, populado pela seed. O contrato `ErpService` não tem
nenhuma leitura de saldo: se alguém muda o estoque no ERP (entrada de mercadoria, ajuste, venda por outro
canal), a loja nunca fica sabendo. O checkout reserva contra um número que pode estar errado, responde `202`,
e o problema só aparece no faturamento. O preço tem o problema oposto: o checkout chama o ERP em toda compra
(`getProductsByIds`), então a carga no ERP cresce com o número de pedidos e o checkout responde `503` quando
ele cai.

Este passo faz do ERP o dono do saldo e do preço, e do PostgreSQL da loja um **espelho**: uma linha por
produto com saldo físico (`on_hand`), reservado (`reserved`) e preço. **O checkout lê só o espelho e nunca
chama o ERP.** Um **job de sync no worker** mantém o espelho: a cada ciclo, lê no ERP só os produtos
alterados desde a última leitura (pelo `updatedAt`) e grava saldo e preço no mesmo passo.

Por que assim:
- **o ERP sai do caminho da compra:** a carga nele passa a depender de quantos produtos mudam, não de
  quantos pedidos entram, e o checkout é uma transação local curta;
- **saldo e reserva ficam em colunas separadas** porque o sync não pode apagar as reservas de pedidos ainda
  não faturados: o vendável é `on_hand - reserved`;
- **a conferência final continua no ERP:** o faturamento rejeita o pedido se o saldo não existir.

O custo é a defasagem: preço e saldo ficam atrasados por até um intervalo do sync. A seção "Trade-offs"
lista o que isso causa e o que limita o dano.

**Pré-requisitos:**
- passo 04: `ErpService` e `FakeErpService` (`src/infra/erp/`), com `updatedAt` no `ErpProduct`;
- passo 10: reserva atômica em `DrizzleOrderRepository.placeOrder`
  (`src/modules/orders/repositories/drizzle-order.repository.ts`) e `PlaceOrderUseCase`;
- passo 16 e passo 19: `markInvoiced`, `markFailed`, `resolveInvoiced` e `resolveFailed` no `OrderRepository`;
- passo 17: `UnstableErpService` e `ERP_OPERATIONS` (`src/infra/erp/unstable-erp.service.ts`);
- `PeriodicTask` (`src/shared/async/periodic-task.ts`), `withTimeout` (`src/shared/async/with-timeout.ts`) e
  `startWorker` (`src/composition/worker.ts`).

## Escopo
- Saldo no ERP: campo no `ErpProduct`, baixa na emissão da nota e leitura de produtos alterados.
- `product_stock` com `on_hand`, `reserved` e preço; reserva e desfechos do pedido nas colunas novas.
- Checkout lendo o preço do espelho, com limite de idade do último sync.
- Job de sync no worker e rota de devtools para rodar um ciclo na hora.
- Rota de devtools para mudar preço e saldo no ERP simulado.
- Script de carga do checkout contra o PostgreSQL do Docker, com o resultado em `docs/checkout.md`.
- Regra de ouro 2 do `AGENTS.md` reescrita, trade-offs no README e alertas de sync parado e de saldo abaixo do
  reservado.
- Fica de fora:
  - refresh do produto no ERP durante o checkout (decisão deste passo: o checkout não chama o ERP);
  - vitrine lendo catálogo e preço do espelho (continua no cache do ERP, passos 08, 09 e 12);
  - produto removido ou desativado no ERP: o sync por `updatedAt` não enxerga remoção (evolução no README);
  - full sync periódico do catálogo (evolução no README);
  - safety stock, segurar unidades fora da venda para cobrir a defasagem (evolução no README);
  - ERP avisando a loja por evento ou webhook (exige mudar o ERP);
  - ERP fake compartilhado entre processos: com RabbitMQ, API e worker têm cada um o seu `FakeErpService`
    (simplificação documentada em `docs/rodar.md`).

## Como o saldo se move

| Momento | `on_hand` | `reserved` |
|---|---|---|
| Checkout reserva `n` | não muda | `+ n`, só se `on_hand - reserved >= n` |
| Pedido `FAILED` (`markFailed`, `resolveFailed`) | não muda | `- n` |
| Pedido `INVOICED` pelo worker (`markInvoiced`) | `- n` (o ERP acabou de baixar) | `- n` |
| Pedido `INVOICED` pela reconciliação ou pela operação (`resolveInvoiced`) | não muda (o sync traz o saldo) | `- n` |
| Sync com `updatedAt` do ERP igual ou mais novo que o guardado | valor do ERP | não muda |
| Sync com `updatedAt` mais antigo | não muda | não muda |

- A baixa local do worker antecipa o que o ERP fez: sem ela, a unidade voltaria a ser vendável até o
  próximo sync.
- **Sem baixa dupla:** a reconciliação resolve o pedido 30 s ou mais depois da nota, quando o sync já pode
  ter aplicado o saldo baixado; por isso `resolveInvoiced` não baixa `on_hand`. No worker, o sync pode
  aplicar o saldo pós-nota entre a nota e o `markInvoiced`; o sync grava também com `updatedAt` igual, e o
  overlap do ciclo seguinte corrige.
- Se o ERP baixar o saldo abaixo do já reservado, o vendável fica negativo: a vitrine mostra `0`, o checkout
  recusa e o log `stock.oversold` avisa. Os pedidos já aceitos seguem para o faturamento, que o ERP rejeita.

## Trade-offs
O README ganha estas linhas na tabela de trade-offs, e `docs/checkout.md` o detalhe.

| Escolha | Ganho | Custo | O que limita o dano |
|---|---|---|---|
| Checkout lê preço e saldo do espelho, sem chamar o ERP | Checkout não depende do ERP nem o sobrecarrega; latência de uma transação local | Preço e saldo atrasados por até um intervalo do sync (1 min) | `expectedUnitPriceCents` garante que o cliente paga o que viu; o faturamento confere o saldo no ERP |
| Saldo baixado no ERP só chega no próximo sync | Sem leitura do ERP por pedido | Pedido aceito com `202` pode virar `FAILED` no faturamento (recusa tardia) | Intervalo curto; a reserva é liberada no `FAILED`; alerta `stock.oversold` |
| Com o ERP fora, a loja vende com o último dado | Checkout segue no ar | Vende com preço e saldo antigos | Passou de `ERP_OUTAGE_TOLERANCE_MS` (15 min) sem sync, o checkout responde `503` |
| Vitrine no cache do ERP e checkout no espelho | Vitrine não muda neste passo | Por até um intervalo do sync (1 min) depois de uma mudança de preço, vitrine e checkout podem divergir: `409 PRICE_CHANGED` | O `409` traz o preço atual do espelho e o cliente tenta de novo |
| Sync incremental pelo `updatedAt` | Lê só o que mudou | Não enxerga produto removido nem mudança gravada com timestamp atrasado além do overlap | Overlap igual ao intervalo (1 min); full sync periódico fica como evolução |
| Leitura do ERP feita logo antes de uma nota e gravada logo depois | Sem lock entre sync e faturamento | `on_hand` fica acima do real até o ciclo seguinte | O ciclo seguinte corrige; o faturamento rejeita o que não existe |
| Reconciliação e operação não baixam `on_hand` | Sem baixa dupla quando o sync já aplicou o saldo pós-nota | Quando a reconciliação emite a nota na hora, `on_hand` fica acima do real por até um ciclo | O ciclo seguinte corrige |
| `INVOICED` do worker atualiza a linha do produto | Unidade faturada não volta a ser vendável | O faturamento disputa o lock da linha com o checkout do mesmo produto | Transações curtas; o script de carga mede com um produto só |
| Checkout depende do worker | Checkout sem chamada ao ERP | Worker parado por mais de `ERP_OUTAGE_TOLERANCE_MS` derruba o checkout (`503`) mesmo com o ERP saudável | Alertas de idade do sync e `products.sync_stalled` |
| `updatedAt` do ERP como sinal de mudança | Sync barato | Supõe que o ERP real atualiza o `updatedAt` quando o saldo muda | Confirmar no ERP real antes de produção; full sync periódico como evolução |

## Requisitos

### 1. Saldo no ERP (`src/infra/erp/`)
- `ErpProduct` ganha `stockOnHand: number` (inteiro, `>= 0`). `updatedAt` passa a cobrir também mudança de
  saldo.
- `ErpService` ganha
  `listProductsUpdatedSince(query: { since: string | null; afterId?: string; limit: number }, options?: ErpCallOptions): Promise<ErpProduct[]>`:
  produtos com `updatedAt >= since` (`null`: todos), ordenados por (`updatedAt`, `id`); `afterId` continua a
  paginação dentro do mesmo `updatedAt`.
- `FakeErpService`:
  - `CATALOG_SEED` (`catalog.seed.ts`) ganha `stockOnHand` por produto, com os valores que hoje estão em
    `SCENARIO_STOCK` (`src/modules/inventory/database/stock.seed.ts`) e 50 nos demais;
  - `createInvoice` baixa o saldo dos itens e atualiza o `updatedAt` de cada produto; saldo insuficiente é
    rejeição de validação (`status: 'rejected'`), como total divergente;
  - `updateProduct` aceita `stockOnHand`.
- `UnstableErpService`: `listProductsUpdatedSince` entra em `ERP_OPERATIONS`. Cenário novo `sync-down` (falha
  100% só nessa operação) em `erp-fault-scenarios.ts`.
- `ObservedErpService`: métrica e span para a operação nova, como as outras.

### 2. Espelho (`src/modules/inventory/`)
- Migration nova em `product_stock`:
  - `available` vira `on_hand integer not null`; o `check` de `on_hand >= 0` continua;
  - `reserved integer not null default 0`, com `check (reserved >= 0)`;
  - `unit_price_cents integer` (null só em linha sem leitura do ERP);
  - `erp_updated_at timestamptz` (o `updatedAt` do ERP da última versão aplicada).
  - Sem backfill de `reserved`: não há pedido real a preservar. Banco local com pedido `PENDING` ou
    `RECONCILING` anterior à migration precisa de reset (`docs/rodar.md`).
- Tabela nova `product_sync_state`, de uma linha só: `last_success_at timestamptz` (fim do último ciclo de
  sync sem falha do ERP). É a idade do espelho inteiro: o sync só toca nos produtos alterados, então a idade
  não pode ser medida por linha.
- `StockReader.findAvailability` não muda de contrato: devolve `greatest(on_hand - reserved, 0)`.
- Repositório ganha (nomes indicativos):
  - `applyErpProducts(products: ErpProduct[]): Promise<{ applied: number; oversold: string[] }>`: upsert
    por produto que grava `on_hand`, `unit_price_cents` e `erp_updated_at` **só quando** o `updatedAt`
    recebido é igual ou mais novo que o guardado (ou não há linha). Nunca toca em `reserved`. Idempotente:
    aplicar o mesmo batch duas vezes não muda nada. `applied` conta só as linhas cujo saldo ou preço mudou.
    `oversold` lista os produtos que ficaram com `on_hand < reserved`;
  - `latestErpUpdatedAt(): Promise<string | null>`: o maior `erp_updated_at`, de onde o sync continua;
  - `markSynced(): Promise<void>`: grava `last_success_at = now()`;
  - `syncAgeMs(): Promise<number | null>`: tempo desde `last_success_at`, pelo clock do banco; `null` sem
    nenhum sync. Alimenta o log `products.sync_stalled` e o gauge de idade;
  - `findPrices(productIds: string[], maxStaleMs: number): Promise<{ stale: boolean; prices: Map<string, number> }>`:
    preço dos produtos com linha e preço, numa query; `stale` é `true` quando `last_success_at` é nulo ou
    mais antigo que `maxStaleMs`, pelo clock do banco.
- Contrato `ProductPriceReader` (só `findPrices`), exportado pelo `index.ts` do módulo para o checkout.
- Seed (`stock.seed.ts`): `buildStockSeed` grava `on_hand`, `unit_price_cents` e `erp_updated_at` a partir
  do `CATALOG_SEED`; `SCENARIO_STOCK` sai. O produto `produto_sem_linha_estoque` continua sem linha na seed
  e ganha a linha no primeiro sync.

### 3. Reserva e desfechos (`src/modules/orders/repositories/drizzle-order.repository.ts`)
- `placeOrder`: `SET reserved = reserved + n WHERE product_id = ? AND on_hand - reserved >= n`, na mesma
  ordem de `productId` e na mesma transação de hoje. Produto sem linha continua `OutOfStockError`.
- `markFailed` e `resolveFailed`: `reserved = reserved - n`, uma vez só, como a devolução de hoje.
- `markInvoiced`: na mesma transação da transição, `reserved = reserved - n` e
  `on_hand = greatest(on_hand - n, 0)`.
- `resolveInvoiced`: na mesma transação da transição, só `reserved = reserved - n`.
- Em todos, só a chamada que mudou o pedido mexe no estoque.
- Os contratos do `OrderRepository` não mudam de assinatura; os comentários que falam em "devolver o estoque"
  passam a dizer "liberar a reserva".

### 4. Checkout (`src/modules/orders/use-cases/place-order.use-case.ts`)
- `PlaceOrderUseCase` troca a dependência `erp` por `prices: ProductPriceReader` e perde `erpTimeoutMs`.
  Nenhuma chamada ao ERP no checkout.

  | Situação | Tratamento |
  |---|---|
  | Espelho `stale` (sem sync com sucesso há mais de `ERP_OUTAGE_TOLERANCE_MS`) | `PricingUnavailableError` (`503 PRICING_UNAVAILABLE`, com `Retry-After`), nada reservado; log `checkout.pricing_unavailable` (`warn`) com `reason: 'mirror_stale'` |
  | Produto sem linha ou sem preço no espelho | `422 PRODUCT_NOT_FOUND`, como hoje |
  | Preço do espelho diferente de `expectedUnitPriceCents` | `409 PRICE_CHANGED` com o preço do espelho, como hoje |
  | Demais casos | Reserva e grava o pedido, como hoje |

- A leitura do preço fica fora da transação da reserva, como a chamada ao ERP ficava.
- O outcome `pricing_unavailable` de `checkout.results` continua existindo, agora só para o espelho stale.
- `ERP_PRICING_TIMEOUT_MS` sai de `src/config.ts` e do `.env.example`.

### 5. Job de sync (`src/modules/inventory/use-cases/sync-products.use-case.ts`)
- `SyncProductsUseCase.runOnce(): Promise<{ applied: number; pages: number }>`:
  1. `since` = `latestErpUpdatedAt()` menos `PRODUCT_SYNC_OVERLAP_MS`; espelho vazio: `null` (catálogo
     inteiro);
  2. lê páginas de `PRODUCT_SYNC_BATCH_SIZE` com `listProductsUpdatedSince`, cada uma com timeout
     `ERP_SYNC_TIMEOUT_MS`, e aplica cada página com `applyErpProducts`;
  3. para na página incompleta ou em `PRODUCT_SYNC_MAX_PAGES` (o resto fica para o ciclo seguinte);
  4. sem falha do ERP no ciclo, chama `markSynced()`.
- Falha ou timeout do ERP encerra o ciclo sem erro para o processo e sem `markSynced()`: log
  `products.sync_failed` (`warn`) e novo attempt no próximo ciclo. Sem retry em loop.
- Várias réplicas podem rodar o mesmo ciclo: o upsert condicional é idempotente. Sem lock.
- Logs:

  | Evento | Nível | Quando |
  |---|---|---|
  | `products.synced` | `info` | Ciclo com `applied > 0`; traz `applied` e `pages` |
  | `products.sync_failed` | `warn` | Um ciclo falhou (`reason`: `timeout` ou `error`). O próximo ciclo tenta de novo e a loja segue vendendo |
  | `products.sync_stalled` | `error` | Um ciclo falhou e o último sync com sucesso tem mais de `ERP_OUTAGE_TOLERANCE_MS` (ou nunca houve): o checkout está respondendo `503`. Traz `ageSeconds`. Sai a cada ciclo que falha nessa condição, junto do `products.sync_failed` |
  | `stock.oversold` | `warn` | Produtos com `on_hand < reserved` depois de um batch; traz `productIds` |

- `products.sync_stalled` e `stock.oversold` entram em `ALERTABLE_LOG_EVENTS`
  (`src/shared/observability/log-events.ts`) e na tabela de alertas de `docs/operacao.md`.
- Métricas: `products.sync.applied` (counter), `products.sync.failures` (counter) e
  `products.sync.age` (gauge em segundos desde `last_success_at`), com alerta sugerido em
  `docs/operacao.md` para idade acima de 5 min.

### 6. Devtools
Rotas com schema zod/OpenAPI e erros em Problem Details, registradas só fora de produção.

| Rota | O que faz |
|---|---|
| `PATCH /devtools/erp/products/{productId}` | Muda `priceCents` e/ou `stockOnHand` no ERP simulado (`updateProduct`); `404` para produto inexistente. Fica em `src/infra/erp/http/erp-products.*`, na API e no worker, como as outras rotas do ERP |
| `POST /devtools/products/sync/run` | Roda um ciclo do sync agora e devolve `applied` e `pages`. Fica em `src/modules/inventory/http/`, no processo que roda o worker |

### 7. Script de carga (`scripts/load-checkout.ts`)
- `pnpm load:checkout` dispara checkouts contra uma API no ar (`make up`, com o PostgreSQL do Docker), só
  com `fetch` nativo, sem dependência nova. Parâmetros por argumento: URL base, total de requests,
  concorrência e quantos produtos diferentes (`1` é o cenário de produto único, que disputa a mesma linha
  de estoque no checkout e no faturamento).
- Antes da rodada, ajusta o saldo dos produtos no ERP simulado (`PATCH /devtools/erp/products`) e roda um
  sync, para todo checkout ser aceito e a rodada medir a escrita; `--no-restock` desliga o ajuste.
- Cada request usa uma `Idempotency-Key` nova e o preço atual da vitrine.
- Imprime requests por segundo, p50, p95 e p99 da latência, e a contagem por status HTTP.
- O resultado de uma rodada (máquina, parâmetros e números) entra em `docs/checkout.md`, na seção de
  capacidade, com a conta de pedidos por mês que ele sustenta. O README cita o número e aponta para lá.
- Não roda no `pnpm test` nem no CI.

### 8. Montagem
- `src/composition/use-cases.ts`: instancia `SyncProductsUseCase`; o `PlaceOrderUseCase` recebe o
  repositório do `inventory` como `ProductPriceReader`.
- `src/composition/worker.ts`: `PeriodicTask` `product-sync` a cada `PRODUCT_SYNC_INTERVAL_MS`, com um ciclo
  já na partida e parado no `stop()` junto do relay e da reconciliação.
- `test/helpers/mirror.ts`: `seedMirror` grava o espelho como um sync o deixaria (saldo do teste, preço da
  seed do ERP e um sync com sucesso agora); os testes que mudam preço ou saldo no ERP rodam
  `useCases.syncProducts.runOnce()` antes de comprar.
- Config (`src/config.ts` e `.env.example`):

  | Variável | Padrão | Para quê |
  |---|---|---|
  | `PRODUCT_SYNC_INTERVAL_MS` | `60000` | Intervalo do job; é a defasagem normal de preço e saldo |
  | `ERP_OUTAGE_TOLERANCE_MS` | `900000` | Tolerância ao ERP fora: tempo sem sync com sucesso a partir do qual o checkout responde `503`. Conta do último sync com sucesso, por qualquer causa (ERP fora ou worker parado) |
  | `PRODUCT_SYNC_BATCH_SIZE` | `100` | Produtos por página |
  | `PRODUCT_SYNC_MAX_PAGES` | `20` | Cap de páginas por ciclo |
  | `PRODUCT_SYNC_OVERLAP_MS` | `60000` | Overlap: quanto o ciclo lê de novo antes do último `updatedAt` visto |
  | `ERP_SYNC_TIMEOUT_MS` | `3000` | Timeout de cada página do sync |

- `AGENTS.md`, regra de ouro 2: "**Cache é dica, não verdade.** Checkout nunca lê preço ou estoque do cache
  (Redis ou memória): lê do espelho do ERP no PostgreSQL da loja, mantido pelo job de sync, e o estoque é
  decidido pela reserva atômica."
- Docs:
  - README: linhas da seção "Trade-offs" deste prompt na tabela de trade-offs (sai a linha "Checkout lê o
    preço direto do ERP"), `on_hand - reserved` em "Sem overselling", a evolução de "Médio prazo" sai, e entram
    como evoluções o safety stock, o full sync periódico e a remoção de produto;
  - `docs/checkout.md`: preço e saldo do espelho, comportamento com o ERP fora, trade-offs e capacidade;
  - `docs/vitrine.md`: disponibilidade = `on_hand - reserved`;
  - `docs/fila-e-worker.md`: job de sync;
  - `docs/operacao.md`: alertas `products.sync_stalled` (loja sem vender), `stock.oversold` e idade do sync;
  - `docs/rodar.md`: rotas novas e a simplificação do ERP fake por processo (com RabbitMQ, o `PATCH` do
    ERP vai na porta do worker, que é quem roda o sync e o faturamento).

## Testes
Seguindo a skill `testing`.

**`FakeErpService`, unit test** (`src/infra/erp/fake-erp.service.spec.ts`):
- rejeita a nota quando o saldo de algum item é insuficiente, sem baixar nada;
- `listProductsUpdatedSince` ignora produtos anteriores ao `since`;
- pagina por (`updatedAt`, `id`) sem repetir nem pular produto com o mesmo `updatedAt`;
- `createInvoice` baixa o saldo e atualiza o `updatedAt` dos itens;
- `since: null` devolve o catálogo inteiro.

**`PlaceOrderUseCase`, unit test** (`src/modules/orders/use-cases/place-order.use-case.spec.ts`):
- espelho stale: `PricingUnavailableError`, sem chamar `placeOrder`, com o log `checkout.pricing_unavailable`;
- produto fora do resultado de `findPrices`: `ProductNotFoundError`;
- os testes de preço existentes passam a usar o dublê de `ProductPriceReader` no lugar do ERP.

**`SyncProductsUseCase`, unit test** (`src/modules/inventory/use-cases/sync-products.use-case.spec.ts`):
- ERP falha na segunda página: mantém a primeira aplicada, loga `products.sync_failed`, não chama
  `markSynced` e não lança;
- ERP falha com o último sync além de `ERP_OUTAGE_TOLERANCE_MS`: loga também `products.sync_stalled`
  (`error`) com `ageSeconds`;
- ERP falha com o último sync dentro da tolerância: não loga `products.sync_stalled`;
- para em `PRODUCT_SYNC_MAX_PAGES`;
- espelho vazio usa `since: null`;
- `since` é o maior `erp_updated_at` menos o overlap;
- loga `stock.oversold` com os produtos devolvidos pelo repositório;
- aplica todas as páginas até a incompleta e chama `markSynced`.

**Espelho, integration test** (`test/inventory/stock.repository.test.ts`):
- `applyErpProducts` com `updatedAt` mais antigo que o guardado não muda `on_hand` nem preço;
- com `updatedAt` igual ao guardado, grava o valor do ERP;
- não muda `reserved`;
- devolve em `oversold` o produto que ficou com `on_hand < reserved`;
- `findPrices` devolve `stale: true` sem `last_success_at` e com ele além de `maxStaleMs`;
- cria a linha de um produto novo;
- `findAvailability` devolve `on_hand - reserved`, e `0` quando negativo.

**Checkout, integration test** (`test/orders/checkout.test.ts` e `test/orders/checkout-concurrency.test.ts`):
- sem sync com sucesso dentro de `ERP_OUTAGE_TOLERANCE_MS`: `503 PRICING_UNAVAILABLE`, nada reservado;
- ERP fora (`down`) com sync recente: `202`, com o preço do espelho;
- saldo baixado no ERP para `0` e um ciclo de sync: `409 OUT_OF_STOCK`;
- preço mudado no ERP e um ciclo de sync: `409 PRICE_CHANGED` com o preço novo;
- 50 checkouts simultâneos para 5 unidades continuam em 5 `202` e 45 `409`, com `reserved = 5` e `on_hand`
  intacto;
- um sync aplicado durante pedidos `PENDING` não libera as unidades reservadas.

**Desfechos, integration test** (`test/orders/invoicing-concurrency.test.ts` e
`test/orders/reconciliation-flow.test.ts`):
- `INVOICED` pelo worker baixa `on_hand` e `reserved` uma vez só, mesmo com chamadas simultâneas;
- `INVOICED` pela reconciliação libera `reserved` e não baixa `on_hand`;
- `FAILED` libera só `reserved`;
- saldo baixado no ERP depois do checkout: o faturamento é rejeitado, o pedido vai a `FAILED` e a reserva é
  liberada.

**Espelho e ERP, integration test** (`test/inventory/mirror-drift.test.ts`):
- logo após a reconciliação, e no máximo um ciclo de sync após a nota do worker, `on_hand` é igual ao saldo
  do ERP;
- quando a reconciliação emite a nota, `on_hand` fica intacto até o sync seguinte.

**Devtools, integration test** (`test/erp/erp-products-devtools.test.ts` e `test/inventory/sync-devtools.test.ts`):
- `PATCH` em produto inexistente: `404`; corpo vazio ou valor negativo: `422`;
- `PATCH` de saldo seguido de `POST /devtools/products/sync/run`: a vitrine mostra a nova disponibilidade.

## Restrições
- **NÃO** chame o ERP no checkout, nem como fallback: a defasagem é um trade-off aceito e documentado.
- **NÃO** leia preço nem saldo do checkout no Redis ou em memória: o espelho é a linha do PostgreSQL.
- **NÃO** sobrescreva `reserved` no sync: é o que protege os pedidos em andamento.
- **NÃO** faça retry da chamada ao ERP dentro do ciclo do sync: o próximo ciclo tenta de novo.
- **NÃO** mude o contrato HTTP do checkout (corpo, códigos e headers): só a origem do preço muda.
- **NÃO** mude a vitrine para ler catálogo ou preço do espelho neste passo.
- **NÃO** leve Drizzle para os use cases: o SQL fica no repositório do `inventory`.
- **NÃO** renomeie eventos de `ALERTABLE_LOG_EVENTS` existentes; `products.sync_stalled` e `stock.oversold`
  são só adição.
- **NÃO** suba `products.sync_failed` para `error`: falha de um ciclo se resolve sozinha; o `error` é só
  para a loja parada.
- **NÃO** adicione ferramenta de carga como dependência: o script usa `fetch` nativo.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam; com `TEST_DATABASE_URL`, os testes de concorrência
   passam em PostgreSQL.
2. Com `pnpm dev`: `PATCH /devtools/erp/products/produto_estoque_alto` com `{"stockOnHand": 0}`; em até
   1 min (ou logo após `POST /devtools/products/sync/run`), um `POST /checkout` desse produto responde
   `409 OUT_OF_STOCK` e o log traz `products.synced`.
3. `PATCH` com `{"stockOnHand": 7}` e `POST /devtools/products/sync/run`: `GET /products` mostra
   `availableQuantity: 7`.
4. Um checkout `202` não gera span nem métrica de `erp.getProductsByIds`.
5. `PUT /devtools/erp/faults/scenarios/down`: o checkout responde `202` e o log traz `products.sync_failed`
   a cada ciclo. Com `ERP_OUTAGE_TOLERANCE_MS=20000`, 20 s depois do último sync com sucesso o checkout responde
   `503 PRICING_UNAVAILABLE` e o ciclo seguinte loga `products.sync_stalled` (`error`).
6. Um checkout faturado: `make psql` mostra `on_hand` e `reserved` do produto uma unidade abaixo do que
   estavam com o pedido `PENDING`.
7. `PATCH` com `stockOnHand` abaixo do reservado e um sync: log `stock.oversold` com o `productId`.
8. Com `make up`, `pnpm load:checkout` termina sem `5xx` e os números da rodada estão em `docs/checkout.md`.
