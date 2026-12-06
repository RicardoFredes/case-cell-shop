# 09 - Cache Resiliente da Vitrine

## Objetivo
Fazer a vitrine aguentar o ERP lento ou fora do ar e picos de acesso sem derrubar o ERP:
- **Cache strategies nomeadas (`short`, `long`)**, configuradas em código.
- **Stale-while-revalidate:** depois do `max-age`, a vitrine responde na hora com o dado stale e faz o
  refresh da entry em background.
- **Stale-if-error (fallback):** com o ERP fora, a vitrine serve o último catálogo conhecido por uma
  janela longa, em vez de `503`.
- **Single-flight:** requests simultâneos pela mesma página fazem uma ida só ao ERP (sem cache stampede
  quando a entry expira ou o processo sobe com o cache vazio).
- **Backoff exponencial com full jitter** entre refreshes que falharam, por um helper reutilizável.
- **Transparência:** a resposta diz se o catálogo é stale e a age dele.

Tudo no use case, sobre o contrato `Cache` (`get`/`set`), que não muda: vale igual para o
`MemoryCache` e para o Redis (passo 12).

**Pré-requisito:** passo 08 concluído (cache-aside com TTL).

## Escopo
- Cache strategies, helper de backoff, `ListProductsUseCase`, rota da vitrine (meta e header),
  montagem e testes.
- Fica de fora: Redis (12), lock distribuído entre instâncias (evolução documentada), worker de refresh
  por `updated_at` (opcional, fim do plano), métricas (observabilidade).

## Requisitos

### 1. Cache strategies (`src/infra/cache/cache-strategies.ts`)
Config em código, não em variável de ambiente: é política de produto, versionada e revisada junto com o
código. Fica fora do contrato `Cache` (que é só armazenamento) e é exportada pelo index do módulo.

```ts
export type CacheStrategy = {
  freshMs: number;                 // max-age
  staleWhileRevalidateMs: number;  // after max-age: serve stale, refresh in background
  staleIfErrorMs: number;          // after max-age: serve stale when the origin fails
};

export const CACHE_STRATEGIES = {
  short: { freshMs: 1_000, staleWhileRevalidateMs: 9_000, staleIfErrorMs: 86_400_000 },
  long: { freshMs: 3_600_000, staleWhileRevalidateMs: 82_800_000, staleIfErrorMs: 86_400_000 },
} as const satisfies Record<string, CacheStrategy>;
```

**Uso:** `short` serve dados que mudam com frequência, como preço; `long`, dados que quase não mudam.
O catálogo leva preço, então usa `short`: a vitrine vai ao ERP no máximo uma vez a cada 10 s por página
e por instância, e o preço exibido fica defasado no máximo 10 s com o ERP no ar.

Referência: os tempos de `short` e `long` seguem o `CacheShort` e o `CacheLong` do Hydrogen (Shopify);
o `stale-if-error` de 24 h segue o exemplo da documentação da Fastly. Basta uma linha no comentário do
arquivo e no README.

**O que sai do passo 08:** a variável `CATALOG_CACHE_TTL_MS` (e `catalogCacheTtlMs` no `AppDeps`) dá
lugar a `catalogCacheStrategy: CacheStrategy`. `CATALOG_CACHE_MAX_ENTRIES` continua em env: é
sizing da máquina, não política.

### 2. Helper de backoff (`src/shared/async/backoff.ts`)
```ts
export function backoffDelayMs(
  attempt: number,                                     // 1 = first failure
  options: { baseMs: number; maxMs: number; random?: () => number },
): number;
```
- **Full jitter:** `random() * min(maxMs, baseMs * 2 ** (attempt - 1))`. O jitter espalha os retries de
  várias instâncias, em vez de todas baterem no ERP no mesmo instante.
- `random` injetado (padrão `Math.random`): testes determinísticos.
- Função pura e genérica: o retry da queue (passo 18) reaproveita o mesmo helper.

### 3. Entry do cache
- O valor da entry passa a ser `{ page: CatalogPage, cachedAt: number }` (`cachedAt` em epoch ms).
- `cachedAt` vem de um wall clock injetado (`currentTimeMs`, padrão `Date.now`), não de
  `performance.now`: com Redis, instâncias diferentes leem a mesma entry e precisam do mesmo clock.
- A entry é gravada com TTL = `freshMs + max(staleWhileRevalidateMs, staleIfErrorMs)`: o cache a remove
  sozinho depois da janela máxima.

### 4. Estados da leitura do cache (age = agora - `cachedAt`)
| Age | Estado | O que a vitrine faz |
|---|---|---|
| sem entry | `miss` | Fetch no ERP (single-flight) e grava. ERP falhou: `503 CATALOG_UNAVAILABLE` |
| `< freshMs` | `hit` | Responde com a entry, sem chamar o ERP |
| `< freshMs + staleWhileRevalidateMs` | `stale` | Responde na hora com a entry e dispara o refresh em background (single-flight) |
| `< freshMs + staleIfErrorMs` | `revalidate` | Fetch no ERP antes de responder (single-flight). Sucesso: dado novo. Falha: responde com a entry stale (fallback) |

- A disponibilidade continua vindo do banco em todo request, em todos os estados.

### 5. Single-flight
- Mapa por processo `key -> Promise` dos fetches em andamento no ERP; a key sai do mapa quando a promise
  termina (sucesso ou falha).
- Vale para o miss, para a revalidation e para o refresh em background: no máximo uma ida ao ERP por key
  e por processo; quem chega durante o fetch espera a mesma promise.
- Com várias instâncias, cada uma faz no máximo uma ida ao ERP por key. Lock distribuído (`SET NX` no
  Redis) só se o número de instâncias crescer: documentado como evolução.

### 6. Falhas do ERP e backoff
- Refresh em background que falha: a entry stale continua sendo servida; log `warn`
  `products.cache_refresh_failed` com o motivo (`timeout` ou `error`) e o `attempt`. Nunca vira
  unhandled rejection.
- Revalidation que falha com a entry dentro do `stale-if-error`: responde com a entry stale (fallback) e
  registra `products.catalog_unavailable` com `fallback: true`.
- **Backoff após falha:** por key, o use case guarda as falhas seguidas e o instante liberado para o
  próximo retry, `agora + backoffDelayMs(falhas, { baseMs: 1_000, maxMs: 60_000 })` (os dois valores
  ficam junto das strategies, em `cache-strategies.ts`). Antes desse instante, com entry, a vitrine
  responde com ela sem chamar o ERP; sem entry, `503`. Um sucesso zera o contador.
- **Por que isso não fere "retry só na queue, nunca em loop dentro do request":** não há loop nem espera
  dentro do request. Cada request faz no máximo um fetch e responde na hora; quem dispara o próximo
  retry é um request seguinte, depois do backoff. O backoff só espaça os retries para não bater no ERP
  no ritmo do tráfego justamente quando ele está fraco.
- Todos os fetches usam o timeout atual (`ERP_CATALOG_TIMEOUT_MS`).

### 7. Resposta HTTP
- `meta.cache: { stale: boolean, ageSeconds: number }` no envelope da vitrine: `stale` é `true` quando o
  catálogo servido passou do `max-age` (`stale`, ou fallback do `revalidate`); `ageSeconds` é a age da
  entry servida, arredondada para baixo (`0` quando veio do ERP agora).
- Header `Age: <ageSeconds>` (RFC 9111), o padrão HTTP para a age de uma resposta vinda de cache:
  proxies e CDNs entendem sem código novo. O front usa `meta.cache.stale` para avisar que os preços
  podem ter mudado.
- Ambos documentados no OpenAPI.

### 8. Logs
- `products.listed` passa a ter `cache: 'hit' | 'stale' | 'miss' | 'revalidated' | 'fallback'` e
  `cacheAgeMs`.
- Eventos novos: `products.cache_refreshed` (`debug`) e `products.cache_refresh_failed` (`warn`).

### 9. Composition root e config
- `AppDeps`: sai `catalogCacheTtlMs`, entra `catalogCacheStrategy: CacheStrategy` (obrigatório). O
  `server.ts` passa `CACHE_STRATEGIES.short`; o `createTestApp` passa uma strategy de teste.
- `config.ts` e `.env.example`: sai `CATALOG_CACHE_TTL_MS`.
- Arquivos compartilhados com a outra sessão (`app.ts`, `server.ts`, `config.ts`, `.env.example`,
  `test/helpers/app.ts`, README, PROMPTS.md): avisar antes de commitar.

### 10. README
Seção da vitrine: as strategies `short` e `long` (com a referência numa linha), os estados, o
comportamento com o ERP fora (dentro e depois do `stale-if-error`), `meta.cache` e o header `Age`, o single-flight por instância e o backoff entre
refreshes.

## Testes (escritos antes, comentados)
Seguindo a skill `testing`. Clock e `random` injetados; concorrência com `Promise.all` de verdade.

**Backoff, unit test** (`src/shared/async/backoff.spec.ts`):
- O cap (`maxMs`) limita o delay mesmo com muitos attempts.
- O delay é `random()` vezes o cap exponencial do attempt (tabela `it.each` com attempts 1 a 4).
- Com `random()` em 0 o delay é 0 (full jitter permite o retry imediato).

**Use case, unit test** (`list-products.use-case.spec.ts`):
- Dependency failures:
  - Entry `stale` e ERP falhando: responde com ela (`stale: true`) e registra
    `products.cache_refresh_failed`.
  - Entry além do `stale-while-revalidate` e ERP falhando: responde com ela (fallback) e registra
    `products.catalog_unavailable` com `fallback: true`.
  - Entry além do `stale-if-error` (ou sem entry) e ERP falhando: `CatalogUnavailableError`.
  - Dentro do backoff após uma falha, outro request não chama o ERP; depois do backoff, chama.
  - Falhas seguidas aumentam o backoff (com `random` fixo); um sucesso zera o contador.
- Edge cases:
  - 10 requests simultâneos sem entry fazem uma chamada ao ERP e todos recebem a mesma página.
  - 10 requests simultâneos com entry `stale` disparam um refresh só.
  - Falha no fetch compartilhado chega a todos os requests que a esperavam.
- Happy path:
  - `hit`: não chama o ERP; `stale: false` e a age da entry.
  - `stale`: responde com a entry e grava a página nova em background com `cachedAt` atual e o TTL da
    janela máxima.
  - `revalidate`: fetch no ERP antes de responder e devolve o dado novo (`stale: false`, age 0).

**Fluxo HTTP, integration test** (`test/products/list-products.test.ts`):
- ERP fora com a página stale no cache: `200`, `meta.cache.stale: true` e header `Age`.
- ERP fora depois do `stale-if-error`: `503 CATALOG_UNAVAILABLE`.
- 20 requests simultâneos com o cache vazio: uma chamada ao ERP.
- Preço alterado no ERP: o primeiro request na janela `stale` ainda mostra o preço antigo e dispara o
  refresh; o seguinte mostra o novo.
- Resposta vinda do ERP agora: `Age: 0` e `meta.cache: { stale: false, ageSeconds: 0 }`.
- `/openapi.json` documenta o header `Age` e `meta.cache`.

## Restrições
- **NÃO** mudar o contrato `Cache`.
- **NÃO** fazer retry em loop nem esperar dentro do request.
- **NÃO** deixar unhandled rejection.
- **NÃO** cachear estoque nem erro.
- **NÃO** usar `Date.now()`, `performance.now()` ou `Math.random()` direto: clock e `random` pelo
  construtor.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. Com o ERP fora e o catálogo no cache, a vitrine responde `200` com `meta.cache.stale: true` até o fim
   do `stale-if-error`.
3. Requests simultâneos pela mesma página fazem uma ida só ao ERP por processo.
