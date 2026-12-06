# 08 - Cache em Memória da Vitrine (cache-aside com TTL)

## Objetivo
Tirar o ERP do caminho de cada acesso à vitrine: `GET /products` passa a ler o catálogo do ERP por um
cache com TTL (cache-aside). É o primeiro passo do requisito de cache do desafio; o comportamento sob
falha (stale-while-revalidate, single-flight e fallback) fica no passo 09.

Segue a regra do plano: contrato `Cache` + implementação simples `MemoryCache`, injetada pelo composition
root. O `MemoryCache` serve para testes, dev e uma instância só; produção usa Redis, que entra no passo
12 (logo depois do 09) trocando só a implementação.

**Pré-requisito:** passos 06 e 07 concluídos (`GET /products` com o produto completo).

## Escopo
- Contrato `Cache`, `MemoryCache`, uso do cache no `ListProductsUseCase`, config do TTL e testes.
- Fica de fora: stale-while-revalidate, single-flight e fallback com dado vencido (09), invalidação ativa
  e worker de atualização por `updated_at` (opcional, fim do plano), Redis (12), métricas de hit/miss
  (observabilidade, 20), header de cache na resposta.

## Requisitos

### 1. O que entra no cache (e o que não entra)
- **Entra:** a página do catálogo do ERP (`{ items, totalItems }`), chave
  `products:catalog:page=<page>:limit=<limit>`.
- **Não entra:** a disponibilidade. O estoque vem do banco da loja, a consulta é barata (uma por página)
  e muda a cada venda; cacheá-lo mostraria produto esgotado como disponível. Decisão em aberto 1 do plano.
- **Não entra:** erro do ERP. Falha nunca é cacheada; a próxima requisição tenta de novo.
- O checkout continua lendo o preço direto do ERP. Um preço vencido no cache aparece na vitrine por no
  máximo um TTL, e a trava `409 PRICE_CHANGED` (passo 10) impede a cobrança diferente.

### 2. Contrato (`src/infra/cache/cache.ts`)
```ts
export interface Cache {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlMs: number): Promise<void>;
}
```
- Assíncrono desde já, para o Redis entrar sem mudar o contrato.
- Mínimo, pela regra do ERP (operação entra no passo que a usa): o 09 também resolve com `get`/`set`
  (o valor leva `cachedAt` e o TTL cobre a janela de dado vencido; o single-flight é um mapa de promessas
  no processo, fora do cache). `delete`, `SET NX` e leitura em lote só se algum passo precisar.

### 3. `MemoryCache` (`src/infra/cache/memory-cache.ts`)
- `class MemoryCache implements Cache` sobre a lib `lru-cache` (`pnpm add lru-cache` neste passo): ela
  cuida da expiração por TTL e do limite de entradas; o nosso código é só a casca do contrato.
- `{ maxEntries, now }` pelo construtor; o relógio vai para a opção `perf` da `lru-cache` (testes sem
  espera real).
- **Não usar o `fetch()` da `lru-cache`** (stale-while-revalidate e deduplicação embutidos): essa lógica
  ficaria presa à implementação em memória e sumiria com o Redis. O 09 faz isso no caso de uso.
- **Guarda e devolve cópias via JSON** (`JSON.stringify` no `set`, `JSON.parse` no `get`): o mesmo
  comportamento do Redis. Quem lê não altera o cache, e um valor que não vira JSON (`Date`, `Map`)
  falha já nos testes, não em produção.
- **Limite de entradas (só do `MemoryCache`, fora do contrato):** a chave depende de `page`, que o
  cliente escolhe sem limite superior; sem teto, `?page=1` ... `?page=999999` enchem a memória. Ao passar
  de `maxEntries`, sai a entrada menos usada (LRU). No Redis, o limite é do servidor (`maxmemory` +
  `allkeys-lru`).

### 4. Vitrine (`ListProductsUseCase`)
- Recebe `cache: Cache` e `cacheTtlMs: number` pelo construtor.
- Fluxo: lê o cache; no acerto, não chama o ERP; na falta, chama o ERP (com o timeout atual), grava no
  cache e segue. O estoque é lido do banco nos dois casos.
- Falha do próprio cache (ex.: Redis fora, no futuro) não derruba a vitrine: log `warn`
  `products.cache_unavailable` e segue direto para o ERP.
- O log `products.listed` ganha `cache: 'hit' | 'miss'`; `erpDurationMs` é `0` no acerto.

### 5. Composition root e config
- `CATALOG_CACHE_TTL_MS` (padrão `30000`) e `CATALOG_CACHE_MAX_ENTRIES` (padrão `1000`) no `config.ts` e
  no `.env.example`.
- `AppDeps` ganha `catalogCache: Cache` e `catalogCacheTtlMs: number`, obrigatórios (mesmo padrão do
  timeout do ERP). O `server.ts` cria um `MemoryCache` por processo; o `createTestApp` cria um novo por
  teste (nenhum teste vê o cache de outro).
- Arquivos compartilhados com a outra sessão (`app.ts`, `config.ts`, `.env.example`,
  `test/helpers/app.ts`, README, PROMPTS.md): avisar antes de commitar.

### 6. README
Seção da vitrine: o que é cacheado e o que não é (e por quê), TTL e limite configuráveis, o prazo
máximo de um preço vencido na vitrine e a proteção do checkout. Atualizar o "baseline sem cache".

## Testes (escritos antes, comentados)
Seguindo a skill `testing`.

**`MemoryCache`, unidade** (`src/infra/cache/memory-cache.spec.ts`):
- Chave ausente devolve `undefined`.
- Entrada vence no TTL (relógio injetado: antes do TTL existe, depois não).
- Alterar o valor lido não altera o cache (cópia via JSON).
- Passando de `maxEntries`, a entrada menos usada sai e as outras ficam.
- Caminho feliz: grava e lê o mesmo valor.

**Caso de uso, unidade** (`list-products.use-case.spec.ts`):
- Falha do ERP na falta de cache não grava nada no cache.
- Falha do cache (dublê que rejeita) segue para o ERP e loga `products.cache_unavailable`.
- Acerto não chama o ERP e ainda lê o estoque do banco.
- Falta chama o ERP e grava a página com a chave e o TTL configurados.
- `products.listed` traz `cache: 'hit'` e `cache: 'miss'`.

**Fluxo HTTP, integração** (`test/products/list-products.test.ts`):
- Duas requisições iguais chamam o ERP uma vez (inverte o teste "step 08 flips this").
- Páginas diferentes (`page`/`limit`) são entradas diferentes.
- Preço alterado no ERP só aparece depois do TTL (relógio do cache injetado no `createTestApp`).
- Estoque alterado no banco aparece na hora, mesmo com o catálogo em cache.
- Falha do ERP não é cacheada: a requisição seguinte, com o ERP de volta, responde `200`.

## Restrições
- **NÃO** cachear estoque nem erro.
- **NÃO** ler preço do cache no checkout.
- **NÃO** implementar stale-while-revalidate, single-flight ou fallback (passo 09).
- **NÃO** usar `Date.now()` direto no cache: relógio pelo construtor.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. Dentro do TTL, a vitrine responde sem chamar o ERP; a disponibilidade continua vindo do banco a cada
   requisição.
