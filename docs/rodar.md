# Rodar e comandos

Guia completo. O resumo está no [README](../README.md).

## Rodar com Docker

Requisitos: Docker com o plugin `docker compose` e `make`. Não é preciso ter Node na máquina: as
dependências são instaladas e compiladas dentro da imagem.

```bash
make up-lite   # só API + PostgreSQL, com cache e fila em memória, já com a seed aplicada
make up        # API + PostgreSQL + Redis (cache da vitrine)
make seed      # estoque de demonstração (rode uma vez, com a API de pé)
make up-obs    # API + PostgreSQL + Redis + Grafana com métricas, logs e traces (http://localhost:3001)
make up-queue  # API + worker + PostgreSQL + Redis + RabbitMQ (UI em http://localhost:15672, guest/guest)
make up-all    # tudo: fila, worker e Grafana juntos, já com a seed aplicada
make down      # derruba os containers
```

Com o `make up-queue`, a fila é o RabbitMQ e o worker roda num container próprio (ver
[RabbitMQ e worker em processo próprio](fila-e-worker.md#rabbitmq-e-worker-em-processo-próprio)). Para mandar os traces da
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
| `POST /checkout` | Inicia a compra: confere o preço no espelho do ERP, reserva o estoque e responde `202` com o pedido `PENDING` |
| `GET /orders/{orderId}/status` | Acompanha o pedido (destino do `Location` do checkout) |

### Infraestrutura

| Rota | Descrição |
|---|---|
| `GET /health` | Liveness: o processo está de pé |
| `GET /ready` | Readiness: estado do banco, do cache e (com RabbitMQ) da fila em `checks`; só o banco fora dá `503` (Problem Details com os mesmos `checks`) |
| `GET /metrics` | Métricas no formato do Prometheus (ver [Observabilidade](observabilidade.md#observabilidade)) |
| `GET /docs` | Documentação interativa (Scalar) |
| `GET /openapi.json` | Especificação OpenAPI 3.1 |

### Devtools

Só fora de produção (`NODE_ENV !== 'production'`): servem para simular falhas e operar casos manuais
durante o desenvolvimento, e aparecem no `/docs` com a tag `devtools`.

| Rota | Descrição |
|---|---|
| `PUT /devtools/orders/{orderId}/status` | Força um desfecho do worker num pedido `PENDING` |
| `GET`/`PUT`/`DELETE /devtools/erp/faults` | Liga e desliga falhas simuladas do ERP com a API no ar (ver [ERP instável](fila-e-worker.md#erp-instável)) |
| `GET /devtools/erp/held-calls` e `POST .../{callId}/release` | Lista as chamadas presas no ERP simulado e escolhe o desfecho de cada uma |
| `POST /devtools/reconciliation/run` | Roda um ciclo de reconciliação na hora |
| `PATCH /devtools/erp/products/{productId}` | Muda `priceCents` e/ou `stockOnHand` de um produto no ERP simulado; a loja só enxerga depois de um sync |
| `POST /devtools/products/sync/run` | Roda um ciclo do sync de produtos na hora e devolve `applied` e `pages`; só existe no processo que roda o worker |
| `/devtools/ops/dead-letters` | Lista, reprocessa (uma ou em lote) e descarta mensagens da DLQ (ver [Operação](operacao.md#operação)) |
| `/devtools/ops/orders` | Lista os pedidos sem desfecho, devolve à reconciliação e resolve à mão (ver [Operação](operacao.md#operação)) |

As falhas do ERP valem para o processo que faz a chamada. Com RabbitMQ (`make up-queue`, `make up-all`),
quem fatura é o worker: os cenários de faturamento se ligam nas rotas `/devtools/erp` do worker
(porta `3002`, ver [RabbitMQ e worker em processo próprio](fila-e-worker.md#rabbitmq-e-worker-em-processo-próprio)).

**ERP simulado por processo:** o ERP fake vive na memória de cada processo e volta à seed a cada restart.
Com RabbitMQ, a API e o worker têm cada um o seu: o `PATCH /devtools/erp/products` e o
`POST /devtools/products/sync/run` vão na porta do worker, que é quem roda o sync e o faturamento (a
vitrine continua lendo o catálogo do ERP da API). Pelo mesmo motivo, dois processos com worker no mesmo
banco (por exemplo `make dev` na máquina e `make up-all` no Docker) faturam em ERPs diferentes, e um
rejeita por saldo o que o outro vendeu. Um banco local com pedidos em aberto de antes do espelho precisa de
`make clean`: a reserva deles foi feita na coluna antiga.

## Comandos

| Comando | O que faz |
|---|---|
| `make` | Lista os atalhos do Makefile |
| `make install` | Prepara o ambiente local |
| `make dev` | Prepara o ambiente, sobe o PostgreSQL no Docker, aplica a seed e roda a API em modo watch, com cache e fila em memória e os logs formatados no terminal (`pino-pretty`, opções em `.pino-prettyrc`) |
| `make dev-slow` | O mesmo `make dev`, com o relay do outbox a cada 10 s, a reconciliação a cada 15 s, o sync de produtos a cada 30 s e `LOG_LEVEL=debug`: o pedido fica `PENDING` (com `Retry-After`) por até 10 s, e dá para acompanhar cada status pelo log |
| `make studio` | Drizzle Studio no PostgreSQL do compose |
| `make up-lite` | Sobe só API e PostgreSQL (Redis fica de fora; cache e fila em memória), espera os containers ficarem healthy e aplica a seed |
| `make up` / `make up-obs` | Sobe os containers (com ou sem a stack de observabilidade) |
| `make up-queue` | Sobe também o RabbitMQ e o worker em container próprio (porta `3002` na máquina; para duas réplicas, `WORKER_HOST_PORT=3002-3005` e `--scale worker=2`) |
| `make up-all` | Sobe tudo (`--profile full`: API, worker, PostgreSQL, Redis, RabbitMQ e Grafana), espera os containers ficarem healthy e aplica a seed (idempotente) |
| `make up-all-slow` | O mesmo `make up-all`, com o relay do outbox a cada 10 s, a reconciliação a cada 15 s, o sync de produtos a cada 30 s e `LOG_LEVEL=debug` na API e no worker. Outro processo com worker no mesmo banco (um `pnpm dev` na máquina) publica no ritmo dele e desfaz o efeito |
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
| `pnpm test:unit` / `pnpm test:integration` | Só unidade (`src/**/*.spec.ts`) / só integração (`test/integration/**/*.test.ts`) |
| `TEST_REDIS_URL=redis://localhost:6379 pnpm test` | Roda também o contrato `Cache` e a vitrine contra um Redis real (as keys dos testes usam um prefixo próprio) |
| `TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5672 pnpm test` | Roda também a `RabbitQueue` e o fluxo API → RabbitMQ → worker contra um broker real (cada teste usa filas com prefixo próprio e as apaga no fim) |
| `TEST_DATABASE_URL=... pnpm test` | Roda também as suítes em PostgreSQL real (concorrência do checkout). Use um banco só de testes: a suíte apaga as tabelas |
| `pnpm typecheck` / `pnpm lint` | Checagem de tipos / lint e formatação (biome) |
| `pnpm worker` | Roda o worker em processo próprio, em modo watch (exige `RABBITMQ_URL` e `DATABASE_URL`) |
| `pnpm build` / `pnpm start` | Compila para `dist/` e roda a versão compilada (`pnpm start:worker` para o worker) |
| `pnpm db:generate` | Gera migration a partir dos schemas Drizzle |
| `pnpm db:migrate` / `pnpm db:studio` | Aplica migrations / abre o Drizzle Studio (exigem `DATABASE_URL`) |
