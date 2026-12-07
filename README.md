# case-cell-shop

Serviço backend da **CaseCellShop**: vitrine de produtos com cache, checkout assíncrono e
acompanhamento do status do pedido. Feito para a Parte 1.B do desafio técnico.

> Em construção: por enquanto o serviço expõe a vitrine (`GET /products`) com cache Redis (ou em memória),
> stale-while-revalidate, stale-if-error e single-flight, o checkout com
> reserva atômica de estoque e idempotência (`POST /checkout`), o status do pedido
> (`GET /orders/{orderId}/status`), o evento do pedido gravado no outbox na mesma transação e a base (health check, OpenAPI, erros em Problem
> Details e propagação de `x-request-id`/`x-correlation-id`).

## Rodar com Docker

Requisitos: Docker com o plugin `docker compose` e `make`. Não é preciso ter Node na máquina: as
dependências são instaladas e compiladas dentro da imagem.

```bash
make up        # API + PostgreSQL + Redis (cache da vitrine)
make seed      # estoque de demonstração (rode uma vez, com a API de pé)
make up-obs    # API + PostgreSQL + Redis + Grafana com métricas, logs e traces (http://localhost:3001)
make up-queue  # API + worker + PostgreSQL + Redis + RabbitMQ (UI em http://localhost:15672, guest/guest)
make up-all    # tudo: fila, worker e Grafana juntos, já com a seed aplicada
make down      # derruba os containers
```

Com o `make up-queue`, a fila é o RabbitMQ e o worker roda num container próprio (ver
[RabbitMQ e worker em processo próprio](#rabbitmq-e-worker-em-processo-próprio)). Para mandar os traces da
API e do worker ao Grafana junto, rode `OTEL_EXPORTER_OTLP_ENDPOINT=http://lgtm:4318 make up-queue` com o
`make up-obs` de pé.

O `.env` é opcional aqui: sem ele o compose usa os valores padrão.

## Rodar localmente

Requisitos: Node 26 (versão no `.nvmrc`) e pnpm 11. O `make dev` também precisa do Docker.

```bash
nvm use        # ativa o Node do .nvmrc
make dev       # PostgreSQL no Docker + API na máquina em modo watch (http://localhost:3000)
pnpm dev       # ou: tudo em memória, sem Docker
```

| | `make dev` | `pnpm dev` |
|---|---|---|
| Banco | PostgreSQL do compose (sobe e espera ficar healthy) | PGlite em memória |
| Cache e fila | Em memória, mesmo com `REDIS_URL` ou `RABBITMQ_URL` no `.env` | O que o `.env` disser; com o `.env.example`, em memória |
| Estoque de demonstração | Aplicado antes de subir (`pnpm db:seed`, idempotente) | A API semeia ao subir |
| Dados ao reiniciar | Ficam no volume do PostgreSQL | Somem |
| Drizzle Studio | `make studio` | Não: o PGlite vive dentro do processo da API |

O `make dev` também confere Node e pnpm, instala as dependências e cria o `.env` a partir do
`.env.example` (é o que o `make install` faz sozinho). Para usar o Redis ou o RabbitMQ do Docker com a API
na máquina, rode `pnpm dev` com `REDIS_URL` ou `RABBITMQ_URL` descomentadas no `.env` (`make redis`,
`make rabbitmq`). O `.env` é carregado automaticamente por `pnpm dev` e `pnpm start`.

## Endpoints

Com a API de pé em `http://localhost:3000`:

| Rota | Descrição |
|---|---|
| `GET /products?page=1&limit=20` | Vitrine: catálogo e preço do ERP com a disponibilidade da loja |
| `POST /checkout` | Inicia a compra: confirma preços, reserva o estoque e responde `202` com o pedido `PENDING` |
| `GET /orders/{orderId}/status` | Acompanha o pedido (destino do `Location` do checkout) |
| `PUT /devtools/orders/{orderId}/status` | Só fora de produção: força um desfecho do worker num pedido `PENDING` |
| `GET`/`PUT`/`DELETE /devtools/erp/faults` | Só fora de produção: liga e desliga falhas simuladas do ERP com a API no ar |
| `GET /devtools/erp/held-calls` e `POST .../{callId}/release` | Só fora de produção: lista as chamadas presas no ERP simulado e escolhe o desfecho de cada uma |
| `POST /devtools/reconciliation/run` | Só fora de produção: roda um ciclo de reconciliação na hora |
| `/devtools/ops/dead-letters` | Só fora de produção: lista, reprocessa (uma ou em lote) e descarta mensagens da DLQ (ver [Operação](#operação)) |
| `/devtools/ops/orders` | Só fora de produção: lista os pedidos sem desfecho, devolve à reconciliação e resolve à mão (ver [Operação](#operação)) |
| `GET /health` | Liveness: o processo está de pé |
| `GET /metrics` | Métricas no formato do Prometheus (ver [Observabilidade](#observabilidade)) |
| `GET /ready` | Readiness: estado do banco, do cache e (com RabbitMQ) da fila em `checks`; só o banco fora dá `503` (Problem Details com os mesmos `checks`) |
| `GET /docs` | Documentação interativa (Scalar) |
| `GET /openapi.json` | Especificação OpenAPI 3.1 |

## Comandos

| Comando | O que faz |
|---|---|
| `make` | Lista os atalhos do Makefile |
| `make install` | Prepara o ambiente local |
| `make dev` | Prepara o ambiente, sobe o PostgreSQL no Docker, aplica a seed e roda a API em modo watch, com cache e fila em memória e os logs formatados no terminal (`pino-pretty`, opções em `.pino-prettyrc`) |
| `make studio` | Drizzle Studio no PostgreSQL do compose |
| `make up` / `make up-obs` | Sobe os containers (com ou sem a stack de observabilidade) |
| `make up-queue` | Sobe também o RabbitMQ e o worker em container próprio (`--scale worker=2` para duas réplicas) |
| `make up-all` | Sobe tudo (`--profile full`: API, worker, PostgreSQL, Redis, RabbitMQ e Grafana), espera os containers ficarem healthy e aplica a seed (idempotente) |
| `make rabbitmq` | Sobe só o RabbitMQ, para rodar `pnpm dev` e `pnpm worker` na máquina com `RABBITMQ_URL` no `.env` |
| `make db` | Sobe PostgreSQL e Redis, para a API rodando na máquina |
| `make redis` | Sobe só o Redis e espera ficar healthy |
| `make redis-cli` | Console do Redis |
| `make redis-keys` | Lista as keys do cache com TTL e tamanho, mais o total e a memória usada (filtre com `p='products:*'`) |
| `make redis-flush` | Apaga todas as keys do cache (a próxima request de cada página é um miss) |
| `make redis-get k='<key>'` | Mostra o valor de uma key com o JSON formatado |
| `make seed` | Popula o estoque de demonstração no PostgreSQL (no container da API, se ela estiver no compose; senão, `pnpm db:seed` na máquina) |
| `make logs s=api` | Acompanha os logs de um serviço (JSON cru, o formato que as ferramentas de observabilidade leem) |
| `make ps` / `make psql` | Status dos containers / console do PostgreSQL |
| `make down` / `make clean` | Derruba os containers (o `clean` também apaga os volumes) |
| `pnpm test` | Testes (vitest): unidade e integração |
| `pnpm test:unit` / `pnpm test:integration` | Só unidade (`src/**/*.spec.ts`) / só integração (`test/**/*.test.ts`) |
| `TEST_REDIS_URL=redis://localhost:6379 pnpm test` | Roda também o contrato `Cache` e a vitrine contra um Redis real (as keys dos testes usam um prefixo próprio) |
| `TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5672 pnpm test` | Roda também a `RabbitQueue` e o fluxo API → RabbitMQ → worker contra um broker real (cada teste usa filas com prefixo próprio e as apaga no fim) |
| `TEST_DATABASE_URL=... pnpm test` | Roda também as suítes em PostgreSQL real (concorrência do checkout). Use um banco só de testes: a suíte apaga as tabelas |
| `pnpm typecheck` / `pnpm lint` | Checagem de tipos / lint e formatação (biome) |
| `pnpm worker` | Roda o worker em processo próprio, em modo watch (exige `RABBITMQ_URL` e `DATABASE_URL`) |
| `pnpm build` / `pnpm start` | Compila para `dist/` e roda a versão compilada (`pnpm start:worker` para o worker) |
| `pnpm db:generate` | Gera migration a partir dos schemas Drizzle |
| `pnpm db:migrate` / `pnpm db:studio` | Aplica migrations / abre o Drizzle Studio (exigem `DATABASE_URL`) |

## Vitrine (`GET /products`)

Cada dado tem uma fonte só:

| Dado | Fonte | Como a vitrine usa |
|---|---|---|
| Nome, SKU, descrição, marca, categoria, atributos, imagens, preço e preço "de" | ERP (fake em memória, contrato `ErpService`) | Lido do cache por página; na falta, do ERP com timeout (`ERP_CATALOG_TIMEOUT_MS`, padrão 1500 ms) |
| Disponibilidade | Banco da loja, tabela `product_stock` do módulo `inventory` | Fora do cache: uma consulta por página (`IN`) a cada requisição, nunca uma por item |

```bash
curl 'http://localhost:3000/products?page=1&limit=2'
```

Cada item (resumido):

```json
{
  "id": "case-iphone-15-silicone",
  "sku": "CCS-IP15-SIL",
  "name": "Capinha de Silicone iPhone 15",
  "description": "Silicone macio com toque aveludado e interior em microfibra que protege contra riscos. Compatível com iPhone 15.",
  "brand": "CaseCell",
  "category": "phone-case",
  "attributes": { "deviceModel": "iPhone 15", "material": "Silicone", "color": "Azul" },
  "images": [
    {
      "url": "https://images.casecellshop.example/products/case-iphone-15-silicone/1.webp",
      "alt": "Capinha de Silicone iPhone 15, vista frontal"
    }
  ],
  "priceCents": 5990,
  "compareAtPriceCents": null,
  "currency": "BRL",
  "availableQuantity": 50,
  "inStock": true
}
```

- **Cache strategies:** o tempo de cada entry vem de uma strategy em código
  (`src/infra/cache/cache-strategies.ts`), não de env: é política versionada junto com o código.
  `short` (fresh 1 s, stale-while-revalidate 9 s, stale-if-error 24 h) serve dados que mudam muito, como
  preço; `long` (fresh 1 h, stale-while-revalidate 23 h, stale-if-error 24 h), dados que quase não mudam.
  O catálogo usa `short`. Referência: os tempos seguem o `CacheShort`/`CacheLong` do Hydrogen (Shopify) e
  o stale-if-error de 24 h segue o exemplo da documentação da Fastly.
- **Estados do cache** (uma entry por combinação de `page` e `limit`, age = agora menos `cachedAt`):

  | Age da entry | Estado (`cache` no log) | O que a vitrine faz |
  |---|---|---|
  | sem entry | `miss` | Fetch no ERP e grava; com o ERP fora, `503` |
  | até o fresh | `hit` | Responde com a entry, sem chamar o ERP |
  | até o fim do stale-while-revalidate | `stale` | Responde na hora com a entry e faz o refresh em background |
  | até o fim do stale-if-error | `revalidated` ou `fallback` | Fetch no ERP antes de responder; se o ERP falhar, responde com a entry stale |

- **Transparência:** toda resposta da vitrine diz como o cache a atendeu, no corpo e em headers que o
  navegador e as ferramentas de HTTP entendem:

  | Onde | Exemplo | Para quê |
  |---|---|---|
  | `meta.cache` | `{ "stale": true, "ageSeconds": 3 }` | O front avisar que os preços podem ter mudado no ERP |
  | `Age` (RFC 9111) | `3` | Age do catálogo servido, em segundos |
  | `Cache-Status` (RFC 9211) | `case-cell-shop; hit; ttl=-2; detail=stale-while-revalidate` | Estado do cache: `hit`, `fwd=miss` ou `fwd=stale` (revalidated), `ttl` em segundos (negativo quando stale) e qual janela serviu o stale |
  | `Server-Timing` | `cache;desc="stale", erp;dur=0.0, total;dur=4.6` | Aparece na aba Timing do DevTools: estado do cache e tempos do ERP e total, em ms |
  | `Cache-Control` | `no-cache` | O cache é só do servidor: navegador e CDN não reaproveitam a resposta, porque a disponibilidade muda a cada venda |

  ```bash
  curl -si 'http://localhost:3000/products?limit=1' | grep -iE '^(age|cache-status|server-timing):'   # miss
  sleep 3
  curl -si 'http://localhost:3000/products?limit=1' | grep -iE '^(age|cache-status|server-timing):'   # stale
  ```

  Sem CORS configurado, o front precisa estar na mesma origem para ler esses headers; com outro domínio,
  entram `Access-Control-Expose-Headers` e `Timing-Allow-Origin`.

- **Single-flight:** requests simultâneos pela mesma página esperam o mesmo fetch no ERP, então cada
  instância faz no máximo uma ida ao ERP por página, inclusive com o cache vazio na subida (sem cache
  stampede).
- **Backoff entre refreshes:** depois de uma falha do ERP, a página entra em backoff exponencial com full
  jitter (base 1 s, cap 60 s, helper `backoffDelayMs` em `src/shared/async/backoff.ts`). Durante o
  backoff a vitrine não chama o ERP: responde com a entry stale ou `503`. Não é retry dentro do request:
  cada request faz no máximo um fetch e responde na hora; o backoff só evita bater no ERP no ritmo do
  tráfego justamente quando ele está fraco. Um sucesso zera o backoff.
- **O que não entra no cache:** a disponibilidade, que muda a cada venda e vem do banco em todo request
  (cacheá-la mostraria como disponível um produto já esgotado), e o erro do ERP: uma falha nunca fica
  guardada.
- **Preço defasado:** com o ERP no ar, um preço alterado aparece na vitrine em até 10 s (fresh mais
  stale-while-revalidate); com o ERP fora, o catálogo stale vale por até 24 h. O checkout não lê preço do
  cache: confirma no ERP e responde `409 PRICE_CHANGED` se o cliente viu outro valor, então ninguém é
  cobrado por um preço diferente sem saber.
- **Falha do cache:** se o cache falhar ao ler ou gravar, a vitrine segue direto para o ERP e registra
  `products.cache_unavailable`. O cache é otimização, não dependência.
- **Logs:** com `LOG_LEVEL=debug`, `products.listed` mostra `cache` (`hit`, `stale`, `miss`,
  `revalidated` ou `fallback`), `cacheAgeMs`, `durationMs` e `erpDurationMs`. Refresh em background gera
  `products.cache_refreshed` (debug) ou `products.cache_refresh_failed` (warn); fallback gera
  `products.catalog_unavailable` com `fallback: true`.
- **Cache em memória x Redis:** com `REDIS_URL`, o cache é o `RedisCache`, compartilhado entre as
  instâncias (o log `cache.selected` mostra `driver: "redis"`); sem ela, o `MemoryCache` (sobre a
  `lru-cache`), para testes, dev e uma instância só, com limite de `CATALOG_CACHE_MAX_ENTRIES` entries
  (padrão 1000; sai a menos usada), porque a key inclui a página escolhida pelo cliente. O contrato
  `Cache` é o mesmo, e a lógica de stale e single-flight, que fica no use case, vale igual para os dois.
- **Redis como cache, não como banco:** no compose ele roda com `maxmemory 64mb` e
  `maxmemory-policy allkeys-lru` (descarta a key menos usada, o mesmo papel do limite do `MemoryCache`),
  sem persistência e sem volume. Cada entry é gravada com `PX` (TTL em ms) e o próprio Redis a expira.
- **Redis lento ou fora:** todo comando tem timeout (`REDIS_COMMAND_TIMEOUT_MS`, padrão 200 ms) e, com a
  conexão caída, falha na hora (sem offline queue); a vitrine registra `products.cache_unavailable` e
  responde direto do ERP. A API sobe mesmo com o Redis fora e reconecta em background com backoff
  exponencial e jitter (log `cache.redis_error` enquanto isso, `cache.redis_connected` ao voltar). O Redis
  aparece no `/ready` só como informação: `checks.cache.status` fica `degraded`, mas a resposta continua
  `200`, porque sem ele a vitrine continua respondendo, e tirar todas as instâncias do load balancer por
  causa de um cache compartilhado derrubaria o serviço inteiro.
- **Single-flight com várias instâncias:** continua por instância (no máximo uma ida ao ERP por página
  por instância). Um lock distribuído (`SET NX`) seria a evolução se o número de instâncias crescer.
- **ERP fora ou lento sem catálogo stale utilizável:** a resposta é `503` em Problem Details
  (`CATALOG_UNAVAILABLE`) com `Retry-After: 5`, nunca `500` nem request pendurado. Não há retry dentro do
  request.
- **Produto sem estoque cadastrado:** aparece esgotado (`inStock: false`) e gera o log
  `products.stock_missing`. Na dúvida, não se vende o que não se sabe se existe.
- **Quantidade exata (`availableQuantity`):** exposta por decisão consciente, sabendo que concorrentes
  podem coletá-la. A evolução é trocar o número por uma faixa (`available`, `low`, `sold_out`).
- **Preço "de" (`compareAtPriceCents`):** só aparece quando é maior que o preço de venda. Se o ERP mandar
  um valor menor ou igual, a vitrine devolve `null` e registra `products.invalid_compare_at_price`:
  "de R$ 59,90 por R$ 69,90" seria informação errada ao cliente. O checkout cobra só o `priceCents`.
- **Imagens:** na ordem do ERP (a primeira é a principal), com `alt` para acessibilidade. Produto sem foto
  sai com `images: []` e o front decide o placeholder. As URLs da demo usam o domínio reservado
  `images.casecellshop.example` (RFC 2606) e não carregam arquivo.
- **Evoluções fora do escopo:** status ativo/inativo para esconder produtos descontinuados (o filtro tem
  de ser no ERP, senão a paginação quebra), rota de detalhe `GET /products/{id}` e imagens numa CDN real
  com tamanhos por dispositivo.
- **Produtos de cenário:** a primeira página da vitrine traz um produto por caso de teste manual, todos a
  R$ 49,90, com ids legíveis para usar direto no `curl`:

  | Id | Cenário |
  |---|---|
  | `produto_sem_estoque` | 0 unidades: checkout responde `409 OUT_OF_STOCK` |
  | `produto_uma_unidade` | 1 unidade: o primeiro checkout passa, o segundo recebe `409` |
  | `produto_estoque_baixo` | 3 unidades |
  | `produto_estoque_alto` | 1000 unidades, para testes de carga |
  | `produto_sem_linha_estoque` | sem linha de estoque: aparece esgotado na vitrine |
  | `produto_em_promocao` | preço "de" R$ 69,90 (`compareAtPriceCents`) |
  | `produto_sem_imagem` | sem imagens |
  | `produto_uma_imagem` | uma imagem só |

- **Estoque de demonstração:** os produtos de cenário têm o estoque da tabela acima e os 30 demais, 50
  unidades. A API nunca insere dados ao subir com PostgreSQL: a seed é um comando (`make seed`), não
  migration, e rodar de novo não repõe estoque vendido.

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
[Status do pedido](#status-do-pedido-get-ordersorderidstatus)). O faturamento no ERP será assíncrono; o `202` diz que o pedido foi aceito com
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
  a resposta é `503`. Como a vitrine terá cache, ela pode mostrar um preço defasado; por isso o cliente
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
  em vez de somado; moeda única (BRL). Liberação do estoque quando o faturamento falha chega nos passos
  seguintes.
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

- O contrato já declara os quatro status para o cliente saber o que esperar; até o worker de faturamento
  existir, só `PENDING` aparece.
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
- **Estado atual:** o relay e a fila ainda não existem, então os eventos ficam pendentes
  (`published_at` nulo). Para ver depois de um checkout no Docker:

```bash
make psql
select type, aggregate_id, correlation_id, published_at from outbox_events order by created_at desc limit 5;
```

## Fila e worker

O evento gravado no outbox chega a um worker assíncrono:

```
POST /checkout ──(mesma transação)──▶ outbox_events ──relay──▶ fila ──▶ worker (order.placed)
```

- **Relay** (`OutboxRelay`): a cada `OUTBOX_POLL_INTERVAL_MS` (500 ms) lê até `OUTBOX_BATCH_SIZE` (50)
  eventos pendentes, publica cada um na fila com timeout (`OUTBOX_PUBLISH_TIMEOUT_MS`) e marca
  `published_at`, tudo numa transação. Lote cheio emenda no próximo sem esperar, para esvaziar um acúmulo.
- **Várias réplicas:** a leitura usa `FOR UPDATE SKIP LOCKED`, então dois relays nunca pegam o mesmo
  evento. O teste com dois relays simultâneos em PostgreSQL publica cada um de 20 eventos exatamente uma vez.
- **At-least-once:** o relay publica antes de marcar. Se cair entre as duas coisas, ou se a fila falhar no
  meio do lote, o lote inteiro volta a ser publicado no ciclo seguinte. Duplicata é esperada; perda não.
- **Consumidor idempotente:** o worker valida o evento com o schema versionado e só processa pedido
  `PENDING`. Evento repetido de pedido que já passou disso é ignorado (`order_event.duplicate`). Os logs do
  worker carregam o `correlationId` da requisição de checkout.
- **Fila:** contrato `Queue`, com duas implementações escolhidas pela config:

  | Modo | Quando | Onde roda o worker |
  |---|---|---|
  | Em memória (`MemoryQueue`, sobre a lib [`fastq`](https://github.com/mcollina/fastq)), sem `RABBITMQ_URL` | `make dev`, `make up`, testes | No processo da API |
  | RabbitMQ (`RabbitQueue`), com `RABBITMQ_URL` | `make up-queue`, produção | Em processo próprio (`src/worker.ts`); a API só publica |

  O que é igual nos dois (span, métricas, decisão entre retry e DLQ, logs) fica no `DeliveryProcessor`.
- **Fora da readiness:** o checkout não depende da fila, porque grava no outbox. Com a fila fora, os eventos
  só se acumulam como pendentes até ela voltar. Com RabbitMQ, o `/ready` mostra a conexão (`queue`: `ok` ou
  `degraded`), sempre com `200`, como o cache.
- **Encerramento:** para o relay, fecha o HTTP e esvazia a fila antes de fechar cache e banco.

### RabbitMQ e worker em processo próprio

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
- **Por que a DLQ fica no banco, e não numa fila do broker:** as rotas de [Operação](#operação) consultam,
  filtram e guardam o desfecho de cada mensagem, e ler uma fila é consumir. A mesma DLQ vale nos dois modos.
- **Parking queue:** para devolver as mensagens à fila principal, use "Move messages" na UI de management
  (`http://localhost:15672`, fila `case-cell-shop.worker.parking`, destino `case-cell-shop.worker`). A
  mensagem volta com o attempt em que parou: se falhar de novo, vai direto para a DLQ do banco.
- **Várias réplicas:** cada worker é um consumer da mesma fila, e o broker entrega cada mensagem a um por
  vez (`docker compose --profile queue up -d --scale worker=2`). Relay e reconciliação já usam
  `FOR UPDATE SKIP LOCKED`.
- **Worker:** `src/worker.ts` exige `RABBITMQ_URL` e `DATABASE_URL` (a fila em memória e o PGlite não
  atravessam processos), não aplica migrations (só a API migra) e não publica os gauges do banco (só a API,
  para não dobrar as séries). Tem HTTP próprio na `WORKER_PORT` (`3002`): `/health`, `/ready`, `/metrics` e,
  fora de produção, os devtools do ERP. As falhas simuladas do ERP valem para o processo que faz a chamada,
  então os cenários de faturamento se ligam no worker:

  ```bash
  docker compose exec worker node -e \
    "fetch('http://127.0.0.1:3002/devtools/erp/faults/scenarios/slow-invoicing',{method:'PUT'})"
  ```
- **Broker no compose:** `hostname` fixo, porque o RabbitMQ guarda os dados numa pasta com o nome do nó e,
  sem ele, um container recriado sobe vazio. Os plugins ficam em `rabbitmq/enabled_plugins` (management,
  prometheus e shovel). Mudar `RABBITMQ_DELIVERY_LIMIT` muda a declaração da fila: é preciso apagá-la no
  broker antes.
- **Logs:** `queue.selected`, `queue.connected`, `queue.connection_lost`, `queue.retry_failed`,
  `queue.consumer_failed`, além dos de [Retry e DLQ](#retry-e-dlq).

### Faturamento no ERP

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

### Reconciliação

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

### Acompanhar e simular no desenvolvimento

Com `make dev`, um checkout aparece `INVOICED` no status em menos de 1 segundo. O log mostra
`outbox.published` (por lote, com `count`), depois `order_event.received` e `order.invoiced`, esses dois com
o mesmo `correlationId` da resposta.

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

O roteiro completo está em [`http/orders-flow.http`](http/orders-flow.http), no formato da extensão REST
Client do VS Code: fluxo normal até `INVOICED`, cada desfecho forçado pela rota de devtools (com a devolução
do estoque no `FAILED`) e o ERP instável levando o worker sozinho a `RECONCILING` (timeout, resposta perdida
e ERP fora do ar).

### ERP instável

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
| `down` | Toda chamada falha | Vitrine em `stale-if-error` (ou `503` sem cache); checkout `503` sem reservar estoque |
| `no-response` | Nenhuma chamada responde | Os timeouts: a vitrine e o checkout respondem `503` no prazo, nada fica pendurado |
| `flaky` | 20% de falha, 10% sem resposta, 200 ms de latência | Mistura realista: backoff do refresh do cache |
| `slow-invoicing` | Latência de 5 s só no `createInvoice` | Pedido `PENDING` por 3 s no status, até o timeout da fatura levar a `RECONCILING` |
| `invoice-down` | Falha só no `createInvoice` | `RECONCILING` por erro do ERP |
| `invoice-lost-response` | O ERP emite a nota e a resposta se perde | `RECONCILING`: a nota existe e a loja não sabe; a reconciliação acha a nota (`found_invoice`) |
| `lookup-down` | Falha só na consulta da nota | A reconciliação sem resposta do ERP: nada muda, nova tentativa depois |
| `manual-invoicing` | Todo `createInvoice` fica preso até um desfecho manual | O ERP terminando a chamada antes ou depois do timeout, quando se quer (abaixo) |

Para uma combinação própria, `PUT /devtools/erp/faults` com `latencyMs`, `latencyJitterMs`, `failureRate`,
`hangRate`, `lostResponseRate`, `holdRate` (frações de 0 a 1, soma até 1) e `operations` (`listProducts`,
`getProductsByIds`, `createInvoice`, `findInvoiceByOrderId`); campo ausente fica saudável. O log `erp.faults_changed` registra cada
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

### Retry e DLQ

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

Para reprocessar ou descartar as mensagens, ver [Operação](#operação).

**Simplificações** (cada uma com o passo que a resolve):
- **Só no modo em memória (sem `RABBITMQ_URL`):**
  - **Worker no processo da API:** a fila em memória não atravessa processos, então API e worker sobem
    juntos no `server.ts`. Com RabbitMQ, o worker roda em processo próprio e escala e reinicia sem afetar a
    API.
  - **Mensagens só em memória:** se o processo cair, as mensagens já publicadas e não processadas se perdem
    (o outbox já as marcou como publicadas). Com RabbitMQ, a fila é durável e a mensagem só sai depois do
    ack.
- **Pedido fora do job de reconciliação:** um pedido que esgota as tentativas sem resposta do ERP fica
  `RECONCILING` até alguém resolver à mão, pelas rotas de [Operação](#operação).

## Observabilidade

Métricas e traces com **OpenTelemetry**. Os módulos usam só a API (`@opentelemetry/api`); o SDK e os
exporters ficam no composition root (`src/infra/telemetry/telemetry.ts`). Trocar o destino (Datadog, um
Collector) muda só a montagem.

### Métricas (`GET /metrics`)

Formato do Prometheus, servido pela própria API. O exporter não acrescenta a unidade ao nome: um histogram
de segundos sai como `http_server_request_duration_count`, `_sum` e `_bucket`.

| Fluxo | Métrica | Atributos |
|---|---|---|
| HTTP | `http_server_request_duration` (s), `http_server_active_requests` | método, rota (template) e status |
| Vitrine | `catalog_cache_lookups_total` | `outcome`: `hit`, `miss`, `stale`, `revalidated`, `fallback`, `unavailable` |
| ERP | `erp_client_duration` (s) | `erp_operation`; `outcome`: `success`, `error`, `timeout`, `rejected` |
| Checkout | `checkout_results_total` | `outcome`: `placed`, `replayed`, `out_of_stock`, `price_changed`, `product_not_found`, `pricing_unavailable`, `idempotency_key_reused`, `error` |
| Queue | `queue_messages_total`, `queue_message_duration` (s), `queue_depth` (só no modo em memória; com RabbitMQ, a profundidade vem do broker, pelo `rabbitmq_prometheus`) | `message_type`, `outcome` (`processed`, `retry_scheduled`, `dead_lettered`); `state` (`ready`, `waiting_retry`) |
| Faturamento | `orders_invoicing_outcomes_total` | `outcome`: `invoiced`, `rejected`, `uncertain`, `not_recorded` |
| Reconciliação | `orders_reconciliation_outcomes_total` | `outcome`: `invoiced`, `reinvoiced`, `failed`, `retried`, `exhausted` |
| Backlog (banco) | `outbox_events_pending`, `outbox_oldest_pending_age` (s), `dead_letter_messages`, `orders_reconciling` | — |

- **Atributos só de conjunto fechado:** nunca `orderId`, `productId`, `eventId` ou o caminho real. Cada
  valor novo vira uma série nova no Prometheus, e um id por pedido faria a memória crescer sem limite. Por
  isso a rota é o template (`/orders/:orderId/status`), e um caminho que nenhuma rota atende vira
  `http_route="unmatched"`.
- **Backlog lido a cada scrape:** as métricas do banco são uma consulta por scrape, com timeout de 1 s. Se
  o banco não responder, essas séries ficam fora daquele scrape (log `telemetry.gauge_failed`) e o
  `/metrics` continua `200`.
- **Um `MeterProvider` por app, sem global:** cada teste tem o seu e lê as métricas como o Prometheus leria
  (`test/helpers/telemetry.ts`).
- O HTTP é medido pelo `@hono/otel`; o `/metrics` não mede a si mesmo.

### Traces

Ligados por `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP/HTTP); sem a variável, o tracer é no-op e nenhum span sai
do processo.

```bash
make up-obs                       # API + PostgreSQL + Redis + Grafana (LGTM)
# faça um checkout e abra http://localhost:3001: Explore > Tempo, serviço case-cell-shop
```

O roteiro completo, com checkouts de trace id fixo, a leitura do `/metrics` e um faturamento incerto
resolvido pela reconciliação, está em [`http/observability.http`](http/observability.http).

- **Um trace por compra, do checkout ao ERP:** o checkout grava o trace ativo no evento do outbox
  (`trace_context`), o relay o copia para a mensagem e o consumer abre o span `queue.process order.placed`
  como filho dele. No Tempo, o `POST /checkout`, o `orders.invoice` do worker e o `erp.createInvoice`
  aparecem na mesma linha, com o tempo que o evento esperou no outbox. Um `traceparent` recebido no header
  é continuado.
- **Spans:** `checkout.place_order`, `products.list`, `erp.<operação>` (por fora das falhas simuladas, que
  também são medidas), `outbox.relay_cycle` e `orders.reconcile_cycle` (só quando há trabalho),
  `queue.process <tipo>`, `orders.invoice` e `orders.reconcile`.
- **Logs com trace:** dentro de um span amostrado, cada linha de log traz `traceId` e `spanId`. O
  `correlationId` continua: ele existe mesmo com os traces desligados.

**O que ficou de fora:**
- auto-instrumentação de `pg` e `ioredis` (ver [Melhorias se der tempo](#melhorias-se-der-tempo));
- métricas de runtime do Node (CPU, memória, event loop);
- export de métricas por OTLP: hoje só o scrape do Prometheus;
- proteção do `/metrics`: fica aberto como o `/health`, para o scraper da rede interna. Exposto à internet,
  precisa de autenticação ou de ficar fora do ingress público;
- persistência da stack: os dados do Grafana somem quando o container `lgtm` é recriado.

### Grafana: métricas, logs e traces juntos

O `make up-obs` sobe a imagem `grafana/otel-lgtm` (Grafana, Prometheus, Loki, Tempo e um OpenTelemetry
Collector, já ligados entre si) em **http://localhost:3001**, sem login. A configuração versionada fica em
[`observability/`](observability/) e nenhum código da API depende dela.

| Sinal | Como chega | Onde ver |
|---|---|---|
| Métricas | O Prometheus faz scrape do `GET /metrics` da API a cada 5 s; com o RabbitMQ, também de cada réplica do worker e das filas do broker | Painel **CaseCellShop** |
| Logs | O Collector lê o stdout da API nos arquivos de log do Docker (driver `json-file`) e manda para o Loki | Explore > Loki, `{service_name="case-cell-shop"}` |
| Traces | A API manda por OTLP para o Collector, que entrega ao Tempo | Explore > Tempo, ou o link a partir de um log |

- **Do gráfico ao trace:** no painel, um pico de latência ou de `uncertain` aponta o minuto; a linha "Logs"
  (ou o Explore > Loki) mostra as linhas daquele momento, com `event`, `orderId` e `correlationId` como
  campos; o link **Trace** de cada linha abre o trace no Tempo. No sentido contrário, um span no Tempo abre
  os logs dele ("Logs for this span").
- **Só as linhas da API:** o Collector lê os logs de todos os containers e guarda só o JSON com
  `service: case-cell-shop`. O `traceId` e o `spanId` do log viram o trace do registro, e é isso que liga o
  log ao Tempo. O formato do stdout não mudou: ele continua sendo o contrato dos alertas.
- **Painel:** HTTP (taxa, 5xx e latência por rota), checkout e cache da vitrine por desfecho, ERP (p99 e
  falhas por operação), worker, faturamento e reconciliação, backlog no banco e os logs `warn` ou piores.
  Os eventos aparecem em barras por minuto.
- **Com `make dev`** (API fora do Docker): `docker compose --profile observability up -d lgtm` e
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 make dev` levam só os traces ao Grafana. O scrape e a
  leitura dos logs pegam a API do compose.
- **Em produção** cada peça seria um serviço próprio, com retenção e alta disponibilidade, ou uma plataforma
  gerenciada (Grafana Cloud, Datadog). Para o Datadog, o Agent ocupa o lugar do Collector: recebe o OTLP,
  lê o stdout dos containers e faz scrape do `/metrics`; a API não muda.

## Operação

Dois casos terminam fora dos fluxos automáticos e pedem alguém: mensagem na DLQ e pedido que esgotou a
reconciliação sem resposta do ERP. As rotas em `/devtools/ops` agem sobre eles **pelas mesmas transições
condicionais** do worker e da reconciliação, nunca por `UPDATE` livre, e nunca chamam o ERP. O roteiro está
em [`http/ops.http`](http/ops.http).

| Ação | Rota | Por que é segura |
|---|---|---|
| Listar a DLQ | `GET /devtools/ops/dead-letters?status=pending\|resolved&type=&reason=` | Só leitura; mais antiga primeiro, com o payload inteiro |
| Reprocessar uma mensagem | `POST /devtools/ops/dead-letters/{id}/reprocess` | Republica com o mesmo id; o consumer é idempotente, então pedido fora de `PENDING` não chama o ERP. Trava a linha e só a marca depois de publicar: fila fora dá `503 QUEUE_UNAVAILABLE` e ela continua pendente |
| Reprocessar em lote | `POST /devtools/ops/dead-letters/reprocess` com `{ type?, reason?, limit }` | Depois de uma queda (ex.: o banco). Uma transação por mensagem: a que falhar fica pendente e não para as outras |
| Descartar | `POST /devtools/ops/dead-letters/{id}/discard` com `{ note }` | Só marca a linha (`discarded`); para o que reprocessar não conserta, como payload inválido |
| Listar pedidos sem desfecho | `GET /devtools/ops/orders/stuck` | Pedidos incertos com as tentativas esgotadas (`RECONCILIATION_MAX_ATTEMPTS`) |
| Devolver à reconciliação | `POST /devtools/ops/orders/{orderId}/reconciliation/restart` | Zera as tentativas; o job consulta a nota no ERP antes de faturar, como sempre |
| Resolver como `INVOICED` | `POST /devtools/ops/orders/{orderId}/resolve` com `{ status, invoiceId, note? }` | Só muda pedido incerto; quem opera confirmou a nota no ERP |
| Resolver como `FAILED` | o mesmo, com `{ status, note }` | Só muda pedido incerto e devolve o estoque; `note` obrigatória, porque a nota pode existir |

- Nada é apagado: a linha da DLQ resolvida fica com `resolved_at` e `resolution`. Se a mensagem reprocessada
  falhar de novo, ela volta à DLQ como uma linha nova.
- Pedido já com desfecho responde `409 ORDER_NOT_UNCERTAIN`, e mensagem já resolvida responde
  `409 DEAD_LETTER_ALREADY_RESOLVED`, sem mudar nada. Um pedido resolvido à mão fica com `statusReason`
  `manual`. Resolver à mão um pedido que o job ainda tenta é seguro: só um dos dois muda o pedido.
- Toda ação aplicada loga `ops.action` (`warn`) com `action`, `targetType`, `targetId` e `note`.
- O gauge `dead_letter_messages` conta só as mensagens pendentes.
- `OPS_PUBLISH_TIMEOUT_MS` (padrão `2000`) é o prazo para republicar uma mensagem.

### Alertas sugeridos

Os alertas se configuram na plataforma de observabilidade, sobre o JSON que a API escreve no stdout e sobre
o `/metrics`, e não na própria API. Exemplo com o Log Monitor do Datadog:

| Alerta | Query | Condição | O que fazer |
|---|---|---|---|
| Mensagens caindo na DLQ | `@event:queue.dead_lettered` | Acima de N em 5 min | Queda em massa: achar a causa e reprocessar em lote |
| Pedido sem desfecho | `@event:order.reconciliation_exhausted` | Qualquer ocorrência | Confirmar a nota no ERP e resolver o pedido, ou devolvê-lo à reconciliação |
| Mensagem perdida | `@event:queue.dead_letter_failed` (`fatal`) | Qualquer ocorrência | Nem a DLQ gravou: a mensagem existe só no log, que traz o payload inteiro |
| DLQ crescendo | métrica `dead_letter_messages` | Crescendo por 30 min | Mensagens pendentes sem ninguém olhando |

O envio (Slack, PagerDuty, webhook) é configurado no próprio monitor.

No `make up-obs`, estas regras já existem no Grafana (Alerting > Alert rules, pasta `CaseCellShop`), em
[`observability/grafana/alerting/case-cell-shop.yaml`](observability/grafana/alerting/case-cell-shop.yaml),
sem contact point. As de log rodam no Loki sobre o mesmo `event`. Além delas:

| Alerta | Condição | Por quê |
|---|---|---|
| Outbox parado | `outbox_oldest_pending_age` acima de 30 s por 2 min | O relay publica em menos de 1 s: pedidos criados não chegam ao worker |
| ERP em timeout | Mais de 10% das chamadas ao ERP em `timeout` por 5 min | Cada faturamento em timeout vira `RECONCILING` |
| Pedidos incertos acumulando | `orders_reconciling` acima de 0 por 10 min | A reconciliação resolve em poucos ciclos; parado aí, o ERP está fora há tempo |
| Mensagens na parking queue | `rabbitmq_detailed_queue_messages` da fila `case-cell-shop.worker.parking` acima de 0 | Só com o RabbitMQ: a mensagem esgotou o retry e nem a DLQ do banco a guardou (ver [RabbitMQ e worker em processo próprio](#rabbitmq-e-worker-em-processo-próprio)) |

Os limites são ponto de partida para a carga de demonstração; com tráfego real, calibre pelo histórico.

**Nome de evento é contrato.** Os três eventos acima ficam em `ALERTABLE_LOG_EVENTS`
(`src/shared/observability/log-events.ts`), e um teste fixa os nomes. Renomear um deles quebra o monitor em
silêncio, então exige atualizar esta tabela e marcar o commit com `BREAKING CHANGE`.

**Simplificações:**
- **Rotas só em devtools:** não existem em produção. Em produção, os mesmos use cases ficariam atrás de
  autenticação, com o usuário de cada ação gravado numa tabela de auditoria, e não só no log.
- **Reprocesso abre um trace novo:** a DLQ não guarda o `traceContext` da mensagem; o reprocesso se liga ao
  checkout original pelo `correlationId`.
- **Sem envio de alerta pela API:** um webhook configurável na própria API fica como evolução.

## Melhorias se der tempo

Itens avaliados e deixados para o fim, com o motivo.

- **Auto-instrumentação do OpenTelemetry para `pg` e `ioredis`:** os traces da observabilidade usam spans
  manuais. Com a auto-instrumentação, cada query apareceria no trace, inclusive o tempo esperando lock na
  reserva de estoque, que é o ponto quente do checkout sob concorrência.
  - **Custo:** um `src/instrumentation.ts` carregado com `node --import` antes do app (dev, `Dockerfile` e
    start de produção), com o `TracerProvider` registrado ali, e não no composition root. Como o projeto é
    ESM, isso depende de hooks de loader do Node e pede uma validação antes.
  - **Limite:** o PGlite (testes e `make dev` sem `DATABASE_URL`) não é instrumentado; os spans de query
    aparecem só com PostgreSQL (`make up-obs`).
  - **`http` fica de fora** mesmo nesse caso: o span de servidor já sai do middleware, com o template da
    rota, e o ERP fake roda no mesmo processo, sem chamada HTTP de saída.

## Uso de IA

Os principais prompts usados com o Claude Code estão em [`PROMPTS.md`](PROMPTS.md).
