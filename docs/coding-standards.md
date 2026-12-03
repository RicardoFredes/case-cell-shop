# Padrões de código

Padrão **obrigatório** para código novo. A organização dos módulos está em `architecture.md`.
Cada regra tem um motivo; se ela atrapalhar um caso real, discuta antes de abrir exceção e registre a decisão.

## Simplicidade primeiro

O serviço é pequeno, e o código deve continuar pequeno. Antes de criar uma abstração, pergunte:
**existe hoje uma segunda implementação ou um teste que precise trocá-la?** Se não, escreva o código direto.

- Interface só com mais de uma implementação real ou troca necessária em teste (ver a tabela em `architecture.md`).
- Sem classe "Manager", "Factory" ou "Helper" que só repassa chamadas.
- Duplicação pequena é melhor que abstração errada. Extraia na terceira repetição, não na segunda.

## SOLID, na medida deste projeto

### S: responsabilidade única

Cada arquivo tem um motivo para mudar. O serviço contém a regra de negócio e não sabe serializar HTTP
nem falar com Redis.

```ts
// ✅ cada peça muda por um motivo diferente
checkout.routes.ts   // contrato HTTP
checkout.service.ts  // regra do checkout (idempotência, reserva, outbox)
db/memory-db.ts      // como a transação é persistida
erp/erp-client.ts    // timeout e classificação de erro do ERP

// ❌ rota que valida, reserva estoque, chama o ERP e formata erro
```

### O: aberto para extensão, fechado para modificação

Onde já há interface, comportamento novo entra como implementação nova ou decorator, não como `if` no serviço.

```ts
// ✅ trocar o cache não toca no CatalogService
const cache: CacheStore = config.redisUrl ? new RedisCacheStore(redis) : new MemoryCacheStore(clock);

// ✅ timeout + métricas + span em volta do ERP sem alterar o FakeErp
const erp = new ErpClient(new FakeErp(seed, opts), { metrics, logger, timeoutMs });
```

### L: substituição de Liskov

Toda implementação de uma interface respeita o mesmo contrato, **inclusive erros e garantias**.
Se `MemoryCacheStore.tryLock` é exclusivo, `RedisCacheStore.tryLock` também precisa ser. Por isso a
mesma suíte de testes roda contra as duas implementações.

### I: segregação de interfaces

Quem consome recebe só o que usa. Com TypeScript isso não exige interface nova: basta `Pick`.

```ts
// ✅ o catálogo só enxerga a leitura de produtos do ERP
constructor(private readonly deps: { erp: Pick<ErpGateway, 'listProducts'>; cache: CacheStore }) {}

// ❌ o objeto inteiro de infraestrutura injetado em todo lugar
```

### D: inversão de dependência

Serviços recebem dependências pelo construtor, num objeto `deps` nomeado, e o `app.ts` é o único lugar
que instancia. Nada de `new` de infraestrutura dentro de serviço, nem singleton importado.

```ts
export class CheckoutService {
  constructor(private readonly deps: { db: MemoryDb; erp: Pick<ErpGateway, 'listProducts'>; clock: Clock }) {}
}
```

Assim o teste troca só o que precisa (ex.: um `Clock` manual) sem framework de DI.

## Clean code

- **Nomes revelam intenção:** `reserveStock`, `isTerminal`, `staleUntil`. Nada de `data`, `info`, `handle`, `process2`, `utils`.
- **Funções pequenas, um nível de abstração:** o método público do serviço lê como prosa e os detalhes ficam em funções privadas.
- **Limites de tamanho (gatilho para dividir, não meta):** arquivo com 250 linhas, função com 40.
  Divida por responsabilidade, nunca em `helpers.ts` genérico.
- **Sem comentário que repete o código.** Comente o *porquê*: invariante, trade-off, referência à falha que motivou a linha.
- **Sem código morto, flag esquecida ou TODO sem dono.** TODO vira item no README (Limitações) ou issue.
- **Early return** em vez de `if` aninhado.
- **Imutabilidade por padrão:** `readonly` em props e arrays de entrada; mutação só dentro de `db/`.

## TypeScript

- `strict` + `noUncheckedIndexedAccess`. **Proibido `any`**: use `unknown` + narrowing.
- Estados como **união discriminada**, não booleanos combinados:
  ```ts
  type CacheRead<T> =
    | { status: 'HIT' | 'STALE'; value: T; ageMs: number }
    | { status: 'MISS' };
  ```
- `import type` para tipos (`verbatimModuleSyntax`). Imports relativos com extensão `.js` (ESM/NodeNext).
- Valores monetários em **centavos inteiros** (`priceCents`), nunca `number` decimal.
- Datas trafegam como ISO-8601 em UTC; tempo é obtido do `Clock` injetado (testável), nunca `Date.now()` em regra de negócio.
- Validação de entrada externa com zod **na borda** (HTTP, mensagem da fila). Dentro da aplicação os tipos já são confiáveis.

## Erros

- Erro de negócio estende `DomainError`, com `code` estável (`OUT_OF_STOCK`) e `httpStatus`. Nunca `throw 'string'`.
- O módulo `http/` é o **único** que traduz erro em resposta, sempre como Problem Details (RFC 9457):
  ```json
  { "type": "https://casecellshop.dev/errors/out-of-stock", "title": "Estoque insuficiente",
    "status": 409, "code": "OUT_OF_STOCK", "detail": "...", "requestId": "..." , "errors": [...] }
  ```
- Erro inesperado vira `500` genérico para o cliente e log `error` completo (com stack) para nós. Nunca vaze stack ou SQL.
- Erros de integração são **classificados**: transitório (retry), timeout (estado incerto) ou permanente (não tente de novo).
  A classificação acontece no `erp-client`; a decisão sobre o que fazer fica no serviço.

## Concorrência, consistência e resiliência

- **Check-then-act é proibido** para recurso disputado. Use update condicional
  (`... WHERE available >= :q`) ou compare-and-set por `version`.
- Transação cobre tudo o que precisa ser atômico (reserva + pedido + idempotência + outbox) e **nada de I/O externo dentro dela**.
- **Timeout em todo I/O** (`AbortSignal.timeout`). Sem timeout, uma dependência lenta derruba o serviço inteiro.
- **Retry só onde há idempotência** e só na fila: backoff exponencial com *full jitter*, tentativas limitadas, DLQ no fim.
- Consumidor de mensagem é **idempotente** (entrega at-least-once é a regra, não a exceção).
- Mensagens carregam `messageId`, `correlationId` e `traceparent`.

## Observabilidade

Toda funcionalidade nova entrega os três sinais.

**Logs** (pino, JSON):
- Campo `event` estável em `dominio.acao_passado`: `checkout.accepted`, `billing.retry_scheduled`, `cache.origin_failed`.
- Contexto automático: `requestId`, `correlationId`, `orderId`, `trace_id`, `span_id` (não repita à mão).
- Níveis: `info` para fato de negócio, `warn` para degradação recuperável, `error` para quem precisa agir. Nada de `debug` ruidoso em caminho quente.
- Nunca logar dado pessoal sem `redact` (e-mail, documento, endereço).

**Métricas** (Prometheus/OpenMetrics):
- Nome `snake_case` com unidade no sufixo: `_total`, `_seconds`, `_bytes`.
- Counter para eventos, histogram para latência e tamanho, gauge para estado atual (profundidade de fila, idade do mais antigo).
- **Labels de baixa cardinalidade.** `orderId`, `productId` e `customerId` nunca são label: vão para log e span.

**Traces** (OpenTelemetry):
- Span por fronteira: entrada HTTP, serviço, cache, origem, repositório, publish, consumo, chamada ao ERP.
- Nome `componente.operacao` (`cache.get`, `erp.createInvoice`, `billing.process`), atributos com `order.id`, `cache.result`, `messaging.message.id`.
- Contexto propagado através da fila (`traceparent` na mensagem): o trace do checkout continua no worker.

## API e contrato

- Rotas declaradas com `createRoute` do `@hono/zod-openapi`: o mesmo schema valida a requisição e gera o `/openapi.json`.
- Todo response possível (sucesso e erro) está declarado no schema da rota.
- Status semânticos: `202` para aceite assíncrono (com `Location`), `409` para conflito de estado, `422` para requisição bem-formada mas inválida, `503` com `Retry-After` quando a dependência está fora.
- Headers do contrato: `Idempotency-Key` (obrigatório no checkout), `X-Request-Id` e `X-Correlation-Id` (aceitos e devolvidos), `X-Cache`.
- Mudança incompatível de contrato exige versão nova da rota.

## Testes

- **Pirâmide:** muitos testes unitários de serviço e regra pura; integração via `app.request()` (sem subir porta); poucos end-to-end.
- **Não mockar o que é nosso:** use as implementações em memória reais (`db/`, fila, cache). Mock só para fronteira externa, e mesmo assim prefira o `FakeErp` roteirizável.
- **Tempo e aleatoriedade injetados** (`Clock`, `random`) para o teste ser determinístico. Nada de `sleep` arbitrário: espere por condição.
- **Concorrência se testa com concorrência:** `Promise.all` de centenas de checkouts e asserção de invariante (`vendidos === estoque inicial`, `disponível >= 0`).
- Teste de contrato por interface (a mesma suíte roda contra memória e Redis).
- Nome do teste descreve comportamento: `it('devolve o pedido original quando a mesma Idempotency-Key é reenviada')`.
- Todo bug corrigido ganha um teste que falhava antes da correção.

## Configuração

- Toda configuração vem de env, lida **só** em `src/config.ts`, tipada e com default seguro para rodar localmente.
- Nenhum outro arquivo lê `process.env`.
- Segredos nunca no repositório; `.env.example` documenta as variáveis.
