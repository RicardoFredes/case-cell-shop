# 14 - Outbox: o evento do pedido na mesma transação

## Objetivo
Gravar o evento `order.placed` **na mesma transação** que reserva o estoque e cria o pedido, para que nunca exista pedido sem evento (o faturamento nunca aconteceria) nem evento sem pedido (o ERP faturaria um pedido que não existe). É o padrão transactional outbox, a resposta à pergunta 5 do desafio ("publicar antes ou depois de gravar o pedido?"): nenhum dos dois; grava-se o evento junto, e um processo separado publica depois.

**Pré-requisitos:** passos 10, 11 e 13 (`placeOrder` numa transação, idempotência pela chave única, status do pedido).

## Escopo
- Tabela `outbox_events`, contrato versionado do evento `order.placed` e a gravação dentro de `placeOrder`.
- Fica de fora: quem lê o outbox e publica na fila (relay), a fila e o worker (passo 15), faturamento (16), retry e DLQ (18). Até lá, os eventos ficam gravados e não publicados; isso é esperado e vai no README.

## Requisitos

### 1. Tabela `outbox_events` (infraestrutura compartilhada)
O outbox é infraestrutura, não regra de um módulo: outros módulos podem gravar eventos nele depois. Schema em `src/infra/database/outbox.schema.ts` (a fronteira do lint só admite Drizzle em `infra/database`, `repositories/` e `database/`), reexportado em `src/infra/database/schema.ts`; migration `0004` com `pnpm db:generate`.

| Coluna | Tipo | Para quê |
|---|---|---|
| `id` | `uuid` PK | Id do evento; o consumidor usa para deduplicar |
| `type` | `text` | Ex.: `order.placed` |
| `aggregate_id` | `text` | Id da entidade (o `orderId`), para consulta e ordenação por entidade |
| `payload` | `jsonb` | Corpo do evento, validado por um schema zod versionado |
| `correlation_id` | `text` | Liga o processamento assíncrono à requisição que o originou (logs e, depois, traces) |
| `created_at` | `timestamptz` | Ordem de publicação |
| `published_at` | `timestamptz null` | Preenchido pelo relay (passo 15); `null` = pendente |

- Índice parcial em `created_at` `where published_at is null`: o relay vai buscar só os pendentes, sem varrer o histórico.

### 2. Contrato do evento `order.placed` (versão 1)
Schema zod em `src/modules/orders/events/order-placed.event.ts`, dono do formato. O consumidor (passo 15) valida a mensagem com o mesmo schema.

```json
{
  "eventId": "uuid",
  "type": "order.placed",
  "version": 1,
  "occurredAt": "2026-12-06T12:00:00.000Z",
  "orderId": "uuid",
  "totalCents": 11980,
  "currency": "BRL",
  "items": [{ "productId": "case-iphone-15-silicone", "quantity": 2, "unitPriceCents": 5990 }]
}
```
- O evento leva tudo o que o faturamento precisa: o consumidor não consulta o banco da loja para montar a nota.
- `version` permite evoluir o formato sem quebrar consumidores antigos.

### 3. Gravação
- `placeOrder` insere o evento depois do pedido e dos itens, **na mesma transação**. Se a reserva falha (`OutOfStockError`) ou a chave já existe (replay ou `IdempotencyKeyReusedError`), não há evento novo: o rollback leva tudo.
- O `correlationId` vem da requisição: a rota lê do contexto da requisição e passa ao caso de uso em `PlaceOrderInput.correlationId`, que repassa ao repositório. O caso de uso não lê contexto HTTP.
- `eventId` e `occurredAt` são gerados no repositório, dentro da transação (`occurredAt` = `created_at` do pedido).
- Log `checkout.placed` ganha o `eventId`.

## Testes
Seguem a skill `.claude/skills/testing/SKILL.md`: escritos comentados primeiro e revisados antes da implementação.

**Unidade:**
- `order-placed.event.spec.ts`: o schema aceita um evento válido e recusa `version` desconhecida, `items` vazio e `type` diferente.
- `place-order.use-case.spec.ts`: `placeOrder` recebe o `correlationId` da entrada.

**Repositório** (`order.repository.test.ts`, PGlite):
- Pedido sem estoque → nenhum evento gravado.
- Chave repetida (replay) e chave reutilizada com outro corpo → continua um evento só.
- Caminho feliz: um evento `order.placed` pendente (`published_at` nulo), com `aggregate_id` igual ao `orderId`, `correlation_id` gravado e `payload` válido pelo schema, com os itens e o total do pedido.

**Concorrência** (`checkout-concurrency.test.ts`, PGlite e PostgreSQL):
- Estoque 5 e 50 checkouts simultâneos → exatamente 5 eventos, um por pedido.
- 20 repetições simultâneas da mesma chave → um evento.

**Fluxo HTTP** (`checkout.test.ts`): o evento gravado tem o mesmo `correlation_id` do header `x-correlation-id` da resposta.

## Restrições
- **NÃO** publicar em fila nem chamar o ERP neste passo.
- **NÃO** gravar o evento fora da transação do pedido.
- **NÃO** passar `tx` entre módulos: o repositório de `orders` grava em `outbox_events` pelo schema público de `src/infra/database`.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, também com `TEST_DATABASE_URL`.
2. README: seção curta do outbox explicando por que não se publica antes nem depois de gravar o pedido, o formato do evento e que, até o passo 15, os eventos ficam pendentes.
3. Depois de um `curl` no checkout, `make psql` (ou consulta no PGlite por teste) mostra o evento pendente.
