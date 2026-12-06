# 12 - Cache Redis

## Objetivo
Dar à vitrine um cache compartilhado entre instâncias: `RedisCache implements Cache`, injetado pelo
composition root quando há `REDIS_URL`. Sem `REDIS_URL`, continua o `MemoryCache` (testes, dev e uma
instância só).

Só troca a implementação: o contrato `Cache` (`get`/`set`) e o `ListProductsUseCase` não mudam. O
stale-while-revalidate, o stale-if-error e o backoff do passo 09 valem igual, porque o `cachedAt` já usa
wall clock.

**Pré-requisito:** passo 09 concluído.

## Escopo
- `RedisCache`, factory com a conexão, `server.ts` escolhendo a implementação, config, Docker Compose,
  README e testes.
- Fica de fora: lock distribuído para single-flight entre instâncias (`SET NX`, evolução documentada),
  Redis no `/health/ready` (ver requisito 6), métricas de hit/miss (observabilidade, 20), uso do Redis
  pela queue (RabbitMQ, 21).

## Requisitos

### 1. Lib
- `redis` (node-redis, cliente oficial), `pnpm add redis` neste passo.

### 2. `RedisCache` (`src/infra/cache/redis-cache.ts`)
- `class RedisCache implements Cache`, com `{ client, commandTimeoutMs, keyPrefix? }` pelo construtor.
  `client` é tipado só com o que a classe usa (`get`, `set`), então o unit test usa um dublê tipado.
- `get`: `GET` + `JSON.parse`; key ausente devolve `undefined`.
- `set`: `SET key <json> PX ttlMs`: o Redis expira a entry sozinho.
- **Timeout próprio em todo comando** (`withTimeout`, `REDIS_COMMAND_TIMEOUT_MS`, padrão 200 ms): um Redis
  lento não pode segurar a vitrine. O use case já trata a falha do cache (`products.cache_unavailable`) e
  segue para o ERP.
- `keyPrefix` (padrão `''`): isola as keys nos integration tests contra um Redis compartilhado.

### 3. Conexão (`createRedisCache` no mesmo arquivo)
- Monta o client com `url`, `connectTimeout` (`REDIS_CONNECT_TIMEOUT_MS`, padrão 1000 ms) e
  `disableOfflineQueue: true`: com o Redis fora, o comando falha na hora em vez de ficar na offline queue até
  reconectar (e estourar o timeout em todo request).
- Reconexão em background com o `backoffDelayMs` do passo 09 (base 100 ms, cap 5 s).
- **Boot não espera o Redis:** o processo sobe mesmo com o Redis fora (cache é otimização, não
  dependência) e a vitrine vai direto ao ERP até a conexão voltar.
- Logs: `cache.redis_connected` (`info`, no `ready`) e `cache.redis_error` (`warn`, no `error`). O
  listener de `error` é obrigatório: sem ele, o Node derruba o processo.
- Devolve o `RedisCache` e um `close()`, chamado no graceful shutdown depois do banco.

### 4. Composition root e config
- `config.ts` e `.env.example`: `REDIS_URL` (opcional, `redis://` ou `rediss://`),
  `REDIS_COMMAND_TIMEOUT_MS` e `REDIS_CONNECT_TIMEOUT_MS`. `CATALOG_CACHE_MAX_ENTRIES` continua, só para o
  `MemoryCache`.
- `server.ts`: com `REDIS_URL`, `createRedisCache`; sem, `MemoryCache`. Log `cache.selected` com
  `driver: 'redis' | 'memory'`.
- `app.ts` não muda (recebe `catalogCache: Cache`).

### 5. Docker Compose e Makefile
- O serviço `redis` sai do profile `full`/`cache` e passa a subir com `make up`; a `api` depende dele
  (`service_healthy`).
- Configurado como cache, não como banco: `--maxmemory 64mb --maxmemory-policy allkeys-lru` (o Redis
  descarta a entry menos usada, o mesmo papel do `maxEntries` do `MemoryCache`), sem persistência
  (`--save "" --appendonly no`) e sem volume.
- `make db` passa a subir Postgres e Redis, para o `pnpm dev` na máquina com `REDIS_URL` no `.env`.

### 6. Health
- O Redis **não** entra no `/health/ready`: com o Redis fora a vitrine continua respondendo, então tirar a
  instância do load balancer seria pior. A falha aparece nos logs `cache.redis_error` e
  `products.cache_unavailable`.

### 7. README
Seção da vitrine: `MemoryCache` x `RedisCache` (quando cada um entra), timeout do Redis, comportamento
com o Redis fora (boot e request), `maxmemory` + `allkeys-lru`, e que o single-flight continua por
instância (lock distribuído como evolução). Comandos: `make up` já com Redis; `make db` + `REDIS_URL`
para dev.

## Testes (escritos antes, comentados)
Seguindo a skill `testing`.

**`RedisCache`, unit test** (`src/infra/cache/redis-cache.spec.ts`, dublê tipado do client):
- Dependency failures:
  - Comando que não responde rejeita com `TimeoutError` no `commandTimeoutMs` (fake timers).
  - Erro do client chega a quem chamou (quem trata é o use case).
- Happy path:
  - `get` de key ausente devolve `undefined`.
  - `set` grava o JSON com `PX` e o `keyPrefix`; `get` devolve o valor parseado.

**Contrato `Cache`, integration test** (`test/infra/cache.test.ts`): a mesma suíte roda no
`MemoryCache` sempre e no `RedisCache` quando há `TEST_REDIS_URL` (mesmo padrão do `TEST_DATABASE_URL`),
com `keyPrefix` aleatório por teste:
- Key ausente devolve `undefined`.
- Entry expira no TTL.
- Alterar o valor lido não altera o cache.
- Grava e lê o mesmo valor.

**Vitrine com Redis, integration test** (`test/products/list-products-redis.test.ts`):
- Redis fora (URL para uma porta fechada, roda sempre): `GET /products` responde `200` direto do ERP e
  loga `products.cache_unavailable`.
- Com `TEST_REDIS_URL`: duas requests iguais fazem uma chamada ao ERP, e duas apps (duas "instâncias")
  com o mesmo Redis também fazem uma chamada só.

## Restrições
- **NÃO** mudar o contrato `Cache` nem o `ListProductsUseCase`.
- **NÃO** deixar o boot ou um request esperando o Redis: comando com timeout, sem offline queue.
- **NÃO** derrubar o processo por erro do Redis (listener de `error` sempre presente).
- **NÃO** cachear estoque nem erro (continua valendo).

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam (e a suíte com `TEST_REDIS_URL` também).
2. `make up`: a vitrine usa o Redis (`cache.selected` com `driver: 'redis'`), e duas requests seguidas
   fazem uma ida só ao ERP.
3. Com o Redis parado (`docker compose stop redis`), a vitrine continua respondendo `200`.
