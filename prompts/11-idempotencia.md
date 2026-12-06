# 11 - Idempotência do Checkout (`Idempotency-Key`)

## Objetivo
Garantir que retry, duplo clique e reenvio do mesmo checkout **criem um pedido só e reservem o estoque uma vez só**, inclusive quando as requisições repetidas chegam ao mesmo tempo. A repetição devolve a mesma resposta do primeiro checkout.

**Pré-requisito:** passo 10 (`POST /checkout`, `PlaceOrderUseCase`, `DrizzleOrderRepository.placeOrder` numa transação, `orderId` gerado antes da transação).

## Escopo
- Header `Idempotency-Key` no `POST /checkout`, guardado no próprio pedido, com o hash do corpo.
- Fica de fora: idempotência do consumidor da fila e do faturamento no ERP (passos 15 e 16), expiração e limpeza das chaves, escopo por cliente (não há autenticação).

## Requisitos

### 1. Contrato do header
Referência: draft da IETF *The Idempotency-Key HTTP Header Field* (padrão de mercado, usado por Stripe e PayPal).
- `Idempotency-Key` **obrigatório** no `POST /checkout`: texto de 1 a 255 caracteres. O cliente gera um UUID por intenção de compra e repete o mesmo valor em todo retry dessa compra.
- Sem o header → `400` com `code: 'IDEMPOTENCY_KEY_MISSING'`. Vazio ou com mais de 255 caracteres → `400` com `code: 'IDEMPOTENCY_KEY_INVALID'`. (O draft pede `400`, e não o `422` da validação de corpo; o header é declarado como obrigatório no OpenAPI.)
- Mesma chave com **outro corpo** → `422` com `code: 'IDEMPOTENCY_KEY_REUSED'` e `title: 'Idempotency Key Reused'`. Nada é reservado.
- Mesma chave com o **mesmo corpo** → `202` com o mesmo `orderId`, o mesmo `Location`, o mesmo `totalCents`, e o header `Idempotent-Replayed: true`. O `status` é o atual do pedido (hoje sempre `PENDING`).

### 2. Quando a chave fica gravada
- A chave é gravada **só com o pedido**, na mesma transação da reserva: se o checkout falha (`409`, `422`, `503`), nada fica gravado, e repetir com a mesma chave executa de novo. Isso é seguro porque falha não deixa efeito (tudo ou nada).
- O "mesmo corpo" é comparado pelo hash SHA-256 do corpo **já validado** e serializado de forma canônica (itens na ordem enviada, campos em ordem fixa). Espaços e ordem de chaves no JSON não mudam o hash.

### 3. Fluxo (`PlaceOrderUseCase.execute({ idempotencyKey, items })`)
1. **Caminho rápido:** `orders.findByIdempotencyKey(key)`. Existe com o mesmo hash → devolve o pedido como replay, **sem chamar o ERP**. Existe com outro hash → `IdempotencyKeyReusedError`.
2. Senão, o fluxo do passo 10 segue igual (preço no ERP, trava de preço, reserva) e `placeOrder` recebe `idempotencyKey` e `requestHash`.
3. **Corrida:** duas requisições com a mesma chave podem passar juntas pelo passo 1. Dentro da transação, `placeOrder` grava o pedido com `idempotency_key` **único**. A segunda transação espera a primeira e recebe violação de unicidade, faz rollback (a reserva dela é desfeita) e o repositório devolve o pedido existente como replay (ou `IdempotencyKeyReusedError`, se o hash for outro). Resultado: um pedido, uma reserva, as duas respostas `202` com o mesmo `orderId`.
4. Logs: `checkout.replayed` (`info`, com `orderId`) no replay e `checkout.idempotency_key_reused` (`warn`) na chave reutilizada.

### 4. Banco
- `orders` ganha `idempotency_key text not null unique` e `request_hash text not null`. Migration gerada com `pnpm db:generate`.
- Pedidos que já existem no PostgreSQL da demo (criados antes deste passo) recebem `idempotency_key = id` e `request_hash = ''` na própria migration, antes do `not null`: nenhum dado é apagado, e esses pedidos nunca coincidem com uma chave nova.

### 5. Contratos
- `OrderRepository` ganha `findByIdempotencyKey(key): Promise<StoredOrder | null>` (`StoredOrder` = `PlacedOrder` + `requestHash`). `placeOrder` passa a devolver `{ order: PlacedOrder, replayed: boolean }` e lança `IdempotencyKeyReusedError` na corrida com outro corpo.
- O caso de uso devolve `{ order, replayed }`; a rota põe `Idempotent-Replayed: true` quando `replayed`.
- `IdempotencyKeyReusedError` em `errors.ts` (`AppError` 422). Os erros de header (`400`) nascem na camada `http/`.

## Testes (escritos antes, comentados)
Seguem a skill `.claude/skills/testing/SKILL.md`. Os testes do passo 10 passam a enviar uma chave nova por padrão (o helper de requisição gera um UUID), sem mudar nenhuma asserção.

**Unidade** (`place-order.use-case.spec.ts`):
- Chave conhecida com outro hash → `IdempotencyKeyReusedError`, sem chamar o ERP nem `placeOrder`.
- Chave conhecida com o mesmo hash → replay do pedido gravado, sem chamar o ERP nem `placeOrder`, e log `checkout.replayed`.
- Mesmo corpo com espaços ou ordem de campos diferente → mesmo hash (o hash é do corpo validado).
- Caminho feliz: `placeOrder` recebe `idempotencyKey` e `requestHash`.

**Repositório** (`order.repository.test.ts`, PGlite):
- Chave já gravada com o mesmo hash → devolve o pedido existente com `replayed: true` e não desconta estoque de novo.
- Chave já gravada com outro hash → `IdempotencyKeyReusedError` e estoque intacto.
- `findByIdempotencyKey` devolve `null` para chave desconhecida e o pedido com o hash para chave conhecida.

**Fluxo HTTP** (`checkout.test.ts`):
- Sem header → `400 IDEMPOTENCY_KEY_MISSING`; header vazio ou com 256 caracteres → `400 IDEMPOTENCY_KEY_INVALID`; nos dois casos o ERP não é chamado.
- Mesma chave com outro corpo → `422 IDEMPOTENCY_KEY_REUSED` e estoque intacto.
- Checkout que falhou (`409 OUT_OF_STOCK`) e é repetido com a mesma chave depois de haver estoque → executa de novo e responde `202`.
- Mesma chave e mesmo corpo → mesmo `orderId` e `Location`, `Idempotent-Replayed: true`, estoque descontado uma vez só.
- Chaves diferentes e mesmo corpo → dois pedidos (comprar duas vezes de propósito é legítimo).
- `/openapi.json` documenta o header obrigatório e as respostas `400` e `422`.

**Concorrência** (`checkout-concurrency.test.ts`, PGlite e PostgreSQL):
- 20 requisições simultâneas com a mesma chave e o mesmo corpo → todas `202` com o mesmo `orderId`, estoque descontado uma vez, um pedido gravado.

## Restrições
- **NÃO** chamar o ERP no replay.
- **NÃO** gravar a chave fora da transação do pedido (chave sem pedido ou pedido sem chave).
- **NÃO** usar lock distribuído nem tabela de "em andamento": a unicidade do banco resolve a corrida.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, também com `TEST_DATABASE_URL`.
2. README: seção do checkout com o header, o replay, a regra de chave reutilizada, e as simplificações (chave sem expiração, escopo global por falta de autenticação, falha não grava a chave).
3. `curl` com a mesma `Idempotency-Key` duas vezes responde o mesmo `orderId`, a segunda com `Idempotent-Replayed: true`.
