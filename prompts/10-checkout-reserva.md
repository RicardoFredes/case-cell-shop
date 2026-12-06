# 10 - Checkout com Reserva Atômica de Estoque

## Objetivo
Entregar o `POST /checkout` que **nunca vende além do estoque**, mesmo com muitas compras simultâneas do mesmo produto, e responde `202 Accepted` com o pedido em `PENDING`. O cliente nunca é cobrado por um preço diferente do que viu sem saber. Idempotência, status do pedido, outbox e faturamento ficam para os passos seguintes, mas o desenho já deixa o lugar deles na mesma transação.

**Pré-requisitos:** passo 04 (`ErpService` com `getProductsByIds`), passo 06 (tabela `product_stock` no módulo `inventory`, `createTestApp`, `Retry-After` no `AppError`) e a regra de portas como `interface` com `implements` (`prompts/01-setup.md`).

## Escopo
- Tabelas `orders` e `order_items`, módulo `orders`, caso de uso `PlaceOrderUseCase`, rota `POST /checkout`.
- Fica de fora: `Idempotency-Key`, `GET /orders/{orderId}/status`, outbox, faturamento e liberação de estoque em falha (passos seguintes). O checkout **nunca** lê cache.
- Só as três rotas do desafio existem; este passo entrega a segunda.

## Requisitos

### 1. Contrato da rota `POST /checkout`
- Body: `{ items: [{ productId: string, quantity: int, expectedUnitPriceCents: int }] }`.
  - `expectedUnitPriceCents` é o preço que o cliente viu na vitrine (inteiro ≥ 0, obrigatório). É a trava contra cobrar um preço diferente do mostrado.
  - `items` com 1 a 100 itens: teto **técnico** contra payload abusivo e transação longa, não regra de negócio. `quantity` inteiro ≥ 1, sem limite além do estoque. As duas coisas entram no README como simplificação.
  - `productId` repetido no mesmo pedido → `422` (o cliente soma as quantidades; não adivinhamos).
- `202 Accepted` com `HttpResponse.accepted`: `{ orderId, status: 'PENDING', totalCents, currency: 'BRL' }` e `Location: /orders/{orderId}/status`, no padrão async request-reply (RFC 9110: o `Location` do `202` aponta para onde acompanhar o processamento). O `orderId` é da loja, não do ERP. A rota de status chega no passo 11.
- Erros (Problem Details):

  | Status | `code` | Quando |
  |---|---|---|
  | `422` | `VALIDATION_ERROR` | Body inválido, mais de 100 itens ou `productId` repetido |
  | `422` | `PRODUCT_NOT_FOUND` | Algum `productId` não existe no ERP; `errors` aponta `items.N.productId` |
  | `409` | `PRICE_CHANGED` | O preço atual no ERP difere do `expectedUnitPriceCents` de algum item; `errors` aponta `items.N.expectedUnitPriceCents`, com o preço atual na mensagem, e **nada** é reservado |
  | `409` | `OUT_OF_STOCK` | Algum item sem estoque suficiente; `errors` aponta `items.N.quantity`, e **nada** é reservado |
  | `503` | `PRICING_UNAVAILABLE` | ERP com erro ou timeout ao buscar preço; `Retry-After: 5` |

### 2. Fluxo (`PlaceOrderUseCase.execute({ items })`)
1. **Preço vem do ERP, nunca do cache:** `erp.getProductsByIds(ids)` com `withTimeout` (`erpPricingTimeoutMs`, operação `erp.getProductsByIds`), **fora da transação** (regra de ouro 4: I/O externo não segura conexão nem lock). Erro ou timeout → `PricingUnavailableError` com a original em `cause` e log `warn` `checkout.pricing_unavailable`.
2. Falta algum produto → `ProductNotFoundError`, sem tocar no banco.
3. **Trava de preço:** algum item com preço atual diferente do `expectedUnitPriceCents` → `PriceChangedError` (com o preço atual de cada item divergente), sem tocar no banco, e log `info` `checkout.price_changed` (`productIds`). O front mostra o novo preço e o cliente confirma com outro checkout.
4. `orderId = crypto.randomUUID()`, gerado no caso de uso (o passo 10 precisa dele antes da transação).
5. `orders.placeOrder({ orderId, items: [{ productId, quantity, unitPriceCents }] })`: **uma transação**, dentro de um único método de repositório.
6. Sucesso → log `info` `checkout.placed` (`orderId`, `itemCount`, `totalCents`). Sem estoque → `OutOfStockError` sobe sem virar outro erro, com log `warn` `checkout.out_of_stock` (`productIds`).

### 3. Reserva atômica (`DrizzleOrderRepository.placeOrder`)
Dentro da transação:
1. Para cada item, **em ordem de `productId`**:
   ```sql
   UPDATE product_stock
      SET available = available - $quantity, updated_at = now()
    WHERE product_id = $productId AND available >= $quantity
   RETURNING product_id
   ```
   - A condição `available >= $quantity` e a escrita acontecem no mesmo comando: o banco trava a linha, e duas compras nunca decidem pelo mesmo saldo (sem check-then-act).
   - Nenhuma linha afetada (sem estoque ou produto sem linha de estoque) → `OutOfStockError` com os `productIds`, e a transação inteira faz **rollback**: pedido com vários itens reserva tudo ou nada.
   - **Ordem por `productId`** evita deadlock entre pedidos `(A, B)` e `(B, A)` simultâneos.
2. `INSERT` em `orders` (`id uuid`, `status text`, `total_cents`, `currency`, `created_at`) e em `order_items` (`order_id`, `product_id`, `quantity`, `unit_price_cents`). O preço fica **congelado** no pedido.
3. Os passos 10 (chave de idempotência) e 12 (outbox) acrescentam seus `INSERT` nesta mesma transação.

Rede de segurança: o `check (available >= 0)` de `product_stock` recusa estoque negativo mesmo com bug.

**Exceção de fronteira (documentada no prompt 06):** `placeOrder` escreve em `product_stock`, que é do módulo `inventory`, usando o schema público `productStock` do `index.ts` de `inventory`. Reserva, pedido e outbox precisam ser atômicos, e a transação não é passada entre módulos.

### 4. Módulo `orders`
```text
src/modules/orders/
├── database/orders.schema.ts            # orders, order_items
├── repositories/order.repository.ts     # interface OrderRepository + DrizzleOrderRepository implements OrderRepository
├── use-cases/place-order.use-case.ts    # PlaceOrderUseCase
├── http/checkout.routes.ts              # POST /checkout
├── errors.ts                            # OutOfStockError, PriceChangedError, ProductNotFoundError, PricingUnavailableError
└── index.ts
```
- Dependências do caso de uso: `Pick<ErpService, 'getProductsByIds'>` e `OrderRepository`, ambas por `import type`. O caso de uso não importa Hono nem Drizzle.
- `OrderRepository` é `interface` ao lado do repositório (mesmo módulo); `DrizzleOrderRepository implements OrderRepository`.
- Erros: `ConflictError` (`OUT_OF_STOCK`, `title: 'Out Of Stock'`), `ConflictError` (`PRICE_CHANGED`, `title: 'Price Changed'`), `AppError` 422 (`PRODUCT_NOT_FOUND`, `title: 'Product Not Found'`) e `AppError` 503 (`PRICING_UNAVAILABLE`, `title: 'Pricing Unavailable'`, `retryAfterSeconds: 5`). `detail` em português; `errors` por item no formato `{ field, message }`.
- Schemas reexportados em `src/infra/database/schema.ts`; migration gerada com `pnpm db:generate`.

### 5. Preço: decisão e evolução (vai para o README)
- O checkout lê o preço **direto do ERP**, nunca do cache (regra de ouro 2), com uma chamada por pedido, timeout e fora da transação. O custo é o acoplamento de disponibilidade: ERP fora → `503`.
- A vitrine usa cache, então pode mostrar um preço defasado. A divergência nunca vira cobrança silenciosa: o checkout compara com o preço que o cliente viu e responde `409 PRICE_CHANGED`.
- Evoluções documentadas no README: worker que atualiza o cache pelo `updated_at` do ERP (último passo do plano, opcional se sobrar tempo; reduz a defasagem da vitrine) e, na arquitetura de 30 a 90 dias, catálogo e preço no PostgreSQL da loja, sincronizados do ERP, para o checkout ler preço e reservar estoque na mesma transação sem depender do ERP.

### 6. Config e montagem
- `ERP_PRICING_TIMEOUT_MS` (padrão `1500`, inteiro positivo) em `config.ts` e `.env.example`. O padrão vive **só** na config.
- `AppDeps.erpPricingTimeoutMs` obrigatório; o `server.ts` repassa o valor da config. O `app.ts` instancia `DrizzleOrderRepository` e `PlaceOrderUseCase` e registra a rota.
- Nos testes, o timeout entra só no `createTestApp`, com valor curto. Nenhum teste existente muda.

## Testes (escritos antes, comentados)
Seguem a skill `.claude/skills/testing/SKILL.md`: `makeSut` ou `createTestApp`, Arrange-Act-Assert, erros antes do caminho feliz e dublês tipados.

**Unidade** (`src/modules/orders/use-cases/place-order.use-case.spec.ts`):
- ERP com erro → `PricingUnavailableError`, e `placeOrder` não é chamado.
- ERP que não responde no prazo → `PricingUnavailableError` com `TimeoutError` em `cause`, e o `signal` entregue ao ERP fica abortado (`vi.useFakeTimers()`).
- Produto ausente no ERP → `ProductNotFoundError` apontando o índice do item, e `placeOrder` não é chamado.
- Preço do ERP diferente do esperado → `PriceChangedError` apontando o índice do item e o preço atual, e `placeOrder` não é chamado.
- `OutOfStockError` do repositório sobe sem virar outro erro.
- Caminho feliz: preço do ERP repassado ao repositório; `totalCents` soma `quantity × unitPriceCents`; resultado `PENDING`.

**Repositório** (`test/orders/order.repository.test.ts`, PGlite):
- Item sem estoque suficiente → `OutOfStockError`, e **nenhum** item do pedido é descontado nem gravado.
- Produto sem linha de estoque → `OutOfStockError`.
- Caminho feliz: desconta o estoque e grava pedido e itens com o preço congelado.

**Concorrência** (`test/orders/checkout-concurrency.test.ts`, em PGlite e, com `TEST_DATABASE_URL`, em PostgreSQL real):
- Estoque `5` e `50` checkouts simultâneos de `1` unidade (`Promise.all`) → exatamente `5` respostas `202`, `45` respostas `409`, `available` final `0` e `5` pedidos gravados.
- Pedidos `(A, B)` e `(B, A)` simultâneos com estoque para só um → um `202`, um `409`, sem deadlock e sem estoque negativo.
- O PGlite atende uma conexão por vez: ali o teste prova a regra; a prova de concorrência real é a suíte em PostgreSQL, que configura pool e timeout de conexão compatíveis com 50 requisições simultâneas.

**Fluxo HTTP** (`test/orders/checkout.test.ts`, `createTestApp` com PGlite):
- `422` para body inválido, mais de 100 itens e `productId` repetido.
- `422 PRODUCT_NOT_FOUND`, `409 OUT_OF_STOCK` com `errors` por item e `503 PRICING_UNAVAILABLE` com `Retry-After` (dublê de ERP com erro).
- Preço alterado no ERP depois de o cliente ver (`erp.updateProduct`) → `409 PRICE_CHANGED` e o estoque não muda; repetir com o novo `expectedUnitPriceCents` → `202` com o preço novo no total.
- `/openapi.json` documenta `POST /checkout` com `202`, `409`, `422` e `503`.
- Caminho feliz: `202` com envelope, `Location` e `status: 'PENDING'`.

## Restrições
- **NÃO** ler preço nem estoque do cache (regra de ouro 2).
- **NÃO** reservar nem gravar nada quando o preço divergir.
- **NÃO** ler o saldo e depois escrever (check-then-act): a decisão é do `UPDATE` condicional.
- **NÃO** chamar o ERP dentro da transação.
- **NÃO** expor `tx` ao caso de uso nem a outro módulo.
- **NÃO** criar rota além das três do desafio.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, e a suíte de concorrência passa também com `TEST_DATABASE_URL`.
2. README com a seção do checkout, as simplificações (teto de 100 itens) e a decisão de preço da seção 5.
3. `make dev` + `curl -X POST localhost:3000/checkout` responde `202`; repetir até esgotar um produto de estoque baixo responde `409`. Com PostgreSQL (`make up`), rodar `make seed` antes.
