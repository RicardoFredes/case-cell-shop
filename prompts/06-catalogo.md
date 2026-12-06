# 06 - Catálogo sem Cache (baseline da vitrine)

## Objetivo
Entregar o `GET /products` **sem cache**, juntando o catálogo e o preço lidos do ERP (`ErpService`, passo 04)
com a disponibilidade lida do banco da loja. É a vitrine "como ela é hoje": cada acesso vai ao ERP. Este
baseline é a referência que os passos 07 e 08 (cache) precisam superar, medida pelos mesmos logs.

**Pré-requisitos:** passo 04 (`ErpService`, `FakeErpService`, `CATALOG_SEED` e o `erp` já injetado em
`createApp`) e passo 05 (convenção de testes) concluídos e commitados. Este prompt usa o contrato do
ERP **como commitado no 04**.

## Escopo
- Módulo `inventory` (dono da tabela de estoque, leitura da disponibilidade e seed espelhando os ids do
  ERP) e módulo `products` (caso de uso e rota da vitrine), usando o `erp` que o 04 já injeta.
- Fica de fora: cache (07), fallback e stale-while-revalidate (08), simulação de falhas e latência do ERP
  (passo 15, "ERP instável"), reserva de estoque (09), métricas e spans (18), sincronização ERP → estoque da loja
  (só na arquitetura de 30 a 90 dias, no README).

## Requisitos

### 1. Fontes de dados (decididas no plano)
| Dado | Fonte | Neste passo |
|---|---|---|
| Nome, categoria, atributos, preço | ERP (`erp.listProducts`) | Lido a cada requisição, com timeout |
| Disponibilidade | Banco da loja (`product_stock`) | Lida a cada requisição, só para os ids da página |

A paginação é a do ERP: ele é a fonte do catálogo e define a ordem e o `totalItems`. O banco só completa
a disponibilidade dos itens da página (uma consulta com `IN`, nunca uma por item).

### 2. Módulo `inventory` (dono do estoque)
O estoque terá leitura (vitrine, 06), reserva (checkout, 09), liberação quando o faturamento falha (16) e,
mais adiante, sincronização com o ERP. Por isso tem módulo próprio: `products` e `orders` dependem do dono
do estoque, e não um do outro.

```text
src/modules/inventory/
├── database/stock.schema.ts             # product_stock
├── database/stock.seed.ts               # seedStock, buildStockSeed
├── repositories/stock.repository.ts     # DrizzleStockRepository (leitura da disponibilidade)
└── index.ts                             # schema, repositório e seed
```

- `src/modules/inventory/database/stock.schema.ts`: tabela `product_stock`:
  - `product_id text primary key` (o id do ERP);
  - `available integer not null`, com `check (available >= 0)` (rede de segurança no banco contra
    overselling: o passo 09 decide pela reserva atômica, mas o banco recusa estoque negativo mesmo com bug);
  - `updated_at timestamptz not null default now()`.
- Reexportada em `src/infra/database/schema.ts`; migration gerada com `pnpm db:generate` (a `0000_init`
  fica como está).
- **Só o dono escreve SQL na tabela:** `inventory` exporta a `interface StockReader`
  (`findAvailability`) e o `DrizzleStockRepository implements StockReader`. O caso de uso de `products`
  importa só o tipo pelo `index.ts` de `inventory` (regra de portas do `prompts/01-setup.md`), e o
  composition root injeta o repositório.
- **Exceção consciente (passo 09):** o `OrderRepository.placeOrder` do módulo `orders` faz o `UPDATE`
  condicional em `product_stock` dentro da transação do pedido, usando o schema público de `inventory`.
  Reserva, pedido e outbox precisam ser atômicos, e a regra "não expor `tx`" impede passar a transação
  entre módulos. Por isso o schema é público pelo `index.ts`.

### 3. Seed do estoque (só dev/demo)
- `src/modules/inventory/database/stock.seed.ts` (no módulo dono da tabela; a infra não conhece módulos):
  - `seedStock(database, entries)` insere com `on conflict do nothing` e devolve quantas linhas entraram.
    Rodar de novo **não** duplica linhas nem repõe o estoque vendido (a demo de overselling do passo 09
    depende disso).
  - `buildStockSeed(products)` gera as entradas a partir do catálogo recebido; o módulo não importa o
    `CATALOG_SEED`, quem o entrega é o composition root. Distribuição determinística, para a demo ter
    todos os casos: a maioria com `50`, alguns com `0` (esgotados), alguns com `1` a `3` (estoque baixo)
    e **um id do ERP sem linha de estoque** ("produto sem estoque cadastrado"). Sem teste de unidade: são
    dados de exemplo.
- **A API não insere dados ao subir**, e a seed não é migration (migration vai para todos os ambientes):
  - **PostgreSQL** (`make up`, ou `pnpm dev` com `make db` + `DATABASE_URL`): `make seed`. O alvo roda
    `node dist/seed.js` dentro do container da API quando ela está no ar pelo compose; senão, roda
    `pnpm db:seed` na máquina (`tsx --env-file-if-exists=.env src/seed.ts`).
  - `src/seed.ts` é um composition root como o `server.ts`: lê a config, conecta, aplica as migrations,
    roda a seed, loga `db.seeded` com `inserted` e fecha o banco. Sem `DATABASE_URL`, encerra com erro
    explicando que o PGlite em memória vive dentro da API.
  - **PGlite em memória** (`make dev` sem `DATABASE_URL`): o banco nasce vazio e morre com o processo, e
    nenhum comando externo o alcança. Só nesse driver o `server.ts` roda a seed depois das migrations.
    Produção usa sempre PostgreSQL, então nunca insere dados no boot.
- Os testes não usam a distribuição da demo: cada teste insere o estoque de que precisa com `seedStock`.

### 4. Módulo `products`
```text
src/modules/products/
├── use-cases/list-products.use-case.ts  # ListProductsUseCase
├── http/products.routes.ts              # GET /products
├── errors.ts                            # CatalogUnavailableError
└── index.ts                             # registerProductRoutes, ListProductsUseCase, tipos
```

**Dependências do caso de uso** (só o que ele usa):
- ERP: `Pick<ErpService, 'listProducts'>`, com `import type` de `src/infra/erp/index.js` (contrato do 04).
  Só tipo: o caso de uso nunca instancia nem importa o `FakeErpService`.
- Estoque: `StockReader` (`findAvailability(productIds): Promise<Map<string, number>>`), com
  `import type` do `index.ts` de `inventory`. Lista vazia devolve mapa vazio sem ir ao banco.

**Caso de uso** `ListProductsUseCase.execute({ page, limit })`:
1. Chama `erp.listProducts` com `withTimeout` (`ERP_CATALOG_TIMEOUT_MS`, operação `erp.listProducts`),
   repassando o `signal`.
2. Busca a disponibilidade dos ids da página.
3. Devolve `{ items: Product[]; totalItems }`, com
   `Product = { id, name, category, attributes, priceCents, currency: 'BRL', availableQuantity, inStock }`
   (tipo de domínio do módulo; o `ErpProduct` não vaza para a rota). A quantidade exata é exposta por
   decisão do autor, ciente de que concorrentes podem coletá-la; esconder atrás de uma faixa fica como
   evolução documentada no README.
   - Produto do ERP sem linha de estoque → `availableQuantity: 0`, `inStock: false` e log `warn`
     `products.stock_missing` com os ids. Na dúvida, não se vende o que não se sabe se existe.
   - Linha de estoque sem produto no ERP é ignorada (não aparece na vitrine).
4. **Qualquer falha do ERP** (timeout ou erro) vira `CatalogUnavailableError`, com a original em `cause`
   e log `warn` `products.catalog_unavailable` (com `reason: 'timeout' | 'error'`). Falha do banco não é
   tratada aqui: sobe como erro inesperado (500).
5. Sucesso gera log `debug` `products.listed` com `page`, `limit`, `itemCount`, `durationMs` e
   `erpDurationMs`. **É o baseline**: os mesmos campos mostram o ganho do cache no passo 07. Fica em
   `debug` porque o `http.request` já registra a duração de toda requisição em `info`; com
   `LOG_LEVEL=debug` dá para comparar o tempo do ERP antes e depois do cache, até as métricas do passo 18.

O caso de uso não importa Hono nem Drizzle. O relógio para medir duração entra pelo construtor
(`now: () => number`, padrão `performance.now`).

### 5. Erro de domínio
`CatalogUnavailableError extends AppError`: `code: 'CATALOG_UNAVAILABLE'`, `status: 503`,
`title: 'Catalog Unavailable'`, `detail` em português ("Catálogo temporariamente indisponível. Tente
novamente em instantes."). A resposta 503 leva `Retry-After: 5`.

Para isso, o `AppError` ganha a opção `retryAfterSeconds` e o error handler global devolve o header
`Retry-After` quando ela existe. É genérico (serve também a um futuro `429`) e mantém a rota fina.

### 6. Rota `GET /products`
- `createRoute` com `PaginationQuerySchema` e responses `200` (`createPaginatedResponseSchema(ProductSchema)`),
  `422` e `503` (`ProblemDetailsSchema`). `ProductSchema` registrado no OpenAPI como `Product`, com
  exemplos.
- Rota fina: valida, chama o caso de uso e responde com `HttpResponse.paginated`.
- Ligação: o `app.ts` usa o `erp` que já recebe em `AppDeps` (passo 04), instancia o
  `DrizzleStockRepository` de `inventory` e o `ListProductsUseCase` de `products` e registra a rota. O timeout entra por
  `AppDeps.erpCatalogTimeoutMs`, **obrigatório**: o padrão vive só no `config.ts`, e o `server.ts`
  repassa o valor.
- **Montagem do app nos testes:** `test/helpers/app.ts` exporta `createTestApp(overrides?)`, que monta
  as dependências padrão dos testes (logger de teste, banco saudável, `FakeErpService`, timeouts curtos) e
  devolve `{ app, lines, deps }`. Os testes existentes de `createApp` passam a usá-lo, e cada dependência
  nova (ex.: outro timeout no passo 09) muda só o helper. Vale para os próximos passos.

### 7. Config
- `ERP_CATALOG_TIMEOUT_MS` (padrão `1500`, inteiro positivo) em `config.ts` e `.env.example`.

### 8. Comandos
- `package.json`: `db:seed`. `Makefile`: alvo `seed` (descrito na seção 3), listado no `make help`.

### 9. README
Como popular o estoque (`make seed`; automático com PGlite em memória). Seção curta "Vitrine: baseline
sem cache": de onde vem cada dado, o comando `curl` e como ler o
`durationMs` nos logs. Com o ERP fake ainda sem latência, o baseline mostra **o caminho** (uma ida ao ERP
por acesso); a diferença de tempo fica visível quando entrar o passo 15 (ERP instável).

## Testes (escritos antes, comentados)
Segue a convenção do passo 05: unidade ao lado do arquivo (`src/**/*.spec.ts`); integração com banco ou
`app.request()` em `test/**/*.test.ts`, organizada por área, com o mesmo nome do módulo (`test/inventory/` e `test/products/`).

Falhas e lentidão do ERP usam **dublês simples** que implementam `ErpService` (ex.: um que lança erro, um
que só termina quando o `signal` aborta), já que o `FakeErpService` não simula falhas neste momento.

**Caso de uso, unidade** (`src/modules/products/use-cases/list-products.use-case.spec.ts`, dublês das dependências,
`vi.useFakeTimers()` onde houver espera):
- Junta catálogo e disponibilidade; `inStock` segue `availableQuantity > 0`; preço em centavos e `currency: 'BRL'`.
- Repassa `page`/`limit` ao ERP e devolve o `totalItems` dele.
- Produto sem linha de estoque sai com `availableQuantity: 0` e gera `products.stock_missing`.
- Página vazia não consulta o estoque.
- ERP que não responde no prazo → `CatalogUnavailableError` com `TimeoutError` em `cause`, e o `signal`
  entregue ao ERP fica abortado.
- ERP que lança erro → `CatalogUnavailableError` e log `products.catalog_unavailable`.
- Sucesso gera `products.listed` em `debug` com `durationMs` e `erpDurationMs`.

**Erro com `Retry-After`, integração** (em `test/http/problem-details.test.ts`):
- `AppError` com `retryAfterSeconds` sai com o header `Retry-After`; sem a opção, o header não aparece.

**Repositório e seed, integração** (`test/inventory/stock.repository.test.ts`, PGlite):
- `findAvailability` devolve só os ids existentes; lista vazia devolve mapa vazio.
- O banco recusa `available` negativo (`check`).
- `seedStock` é idempotente: rodar duas vezes não duplica linhas nem repõe estoque já vendido, e devolve
  quantas linhas inseriu.

**Fluxo HTTP, integração** (`test/products/list-products.test.ts`, `createTestApp` com PGlite):
- Com o `FakeErpService`: `200` com envelope paginado, itens no formato do contrato e `meta.pagination`
  coerente com o `CATALOG_SEED`.
- `limit=101` e `page=0` → `422` com `errors` por campo.
- Com dublê que falha → `503` Problem Details `CATALOG_UNAVAILABLE` com `Retry-After`.
- Com dublê que não responde → `503` dentro do prazo configurado (timeout curto no teste).
- **Sem cache:** duas requisições iguais chamam o ERP duas vezes (`vi.spyOn(erp, 'listProducts')`).
  O passo 07 inverte esta asserção.
- **Sem cache:** preço alterado no ERP (`erp.updateProduct`) aparece já na requisição seguinte. O passo
  07 troca para "aparece depois do TTL".
- `/openapi.json` documenta `GET /products` com `200`, `422` e `503`.

## Restrições
- **NÃO** criar cache, fallback ou porta `Cache` (passos 07 e 08).
- **NÃO** simular falha ou latência dentro do `FakeErpService` (passo 15, "ERP instável").
- **NÃO** ler estoque do ERP nem preço do banco: cada dado tem uma fonte.
- **NÃO** fazer retry na requisição HTTP (regra de ouro 4).
- **NÃO** consultar o estoque item a item (N+1).
- **NÃO** importar do `src/infra/erp` nada além de tipos nos casos de uso; só o composition root conhece o
  `FakeErpService`.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, sem testes lentos.
2. `make dev` + `curl localhost:3000/products` devolve a vitrine com `products.listed` nos logs.
3. ERP com erro ou lento demais vira `503` Problem Details, nunca `500` nem requisição pendurada.
