# 13 - Status do Pedido (`GET /orders/{orderId}/status`)

## Objetivo
Entregar a terceira rota do desafio: o cliente acompanha o pedido criado pelo checkout seguindo o `Location` do `202`, no padrão async request-reply. O passo é só leitura; quem muda o status é o worker de faturamento (passos seguintes).

**Pré-requisitos:** passos 10 e 11 (`orders` com `PENDING`, `Location: /orders/{orderId}/status` no `202`).

## Escopo
- Rota `GET /orders/{orderId}/status`, caso de uso `GetOrderStatusUseCase` e leitura no `DrizzleOrderRepository`.
- Fica de fora: mudança de status (faturamento, reconciliação), histórico de status, itens do pedido na resposta, autenticação (qualquer um com o `orderId` consulta; o UUID aleatório não é adivinhável, e a simplificação vai para o README).

## Requisitos

### 1. Contrato da rota
- `orderId` no caminho: UUID. Fora do formato → `422 VALIDATION_ERROR` (convenção do projeto para entrada inválida; também evita mandar ao banco um valor que a coluna `uuid` recusaria com erro).
- `200` com `HttpResponse.ok`: `{ orderId, status, totalCents, currency, createdAt }`.
- Pedido inexistente → `404` com `code: 'ORDER_NOT_FOUND'` e `title: 'Order Not Found'`.
- `Cache-Control: no-store`: o status muda com o tempo e nenhum intermediário pode guardar a resposta.
- Enquanto o status não é final (`PENDING`, `RECONCILING`), a resposta traz `Retry-After: 2`, a sugestão de intervalo de consulta do padrão async request-reply. Status final (`INVOICED`, `FAILED`) não traz o header.

### 2. Status do pedido
O contrato já declara todos os status, para o cliente saber o que esperar; até o faturamento existir, só `PENDING` aparece.

| Status | Significado | Final |
|---|---|---|
| `PENDING` | Estoque reservado, aguardando faturamento no ERP | Não |
| `INVOICED` | Faturado no ERP | Sim |
| `RECONCILING` | O ERP não respondeu no prazo; o resultado é incerto e está sendo confirmado (timeout não é falha) | Não |
| `FAILED` | O ERP recusou o faturamento; o estoque é liberado | Sim |

- `OrderStatus` passa a ser a união dos quatro valores, com uma função `isFinalStatus(status)` no módulo `orders` (regra de domínio, testada).

### 3. Caso de uso e repositório
- `OrderRepository` ganha `findById(orderId): Promise<PlacedOrder | null>`.
- `GetOrderStatusUseCase` depende de `Pick<OrderRepository, 'findById'>` e lança `OrderNotFoundError` (`NotFoundError` com `code: 'ORDER_NOT_FOUND'`) quando não acha.
- Sem log próprio: o log de requisição já registra a rota com o `orderId` e o status HTTP, e uma leitura não tem efeito a registrar.

### 4. Montagem
- `registerOrderRoutes` registra a rota nova; `app.ts` instancia o caso de uso com o mesmo `DrizzleOrderRepository` do checkout. Mudança no `app.ts` combinada antes com a outra sessão.

## Testes
Seguem a skill `.claude/skills/testing/SKILL.md`: escritos comentados primeiro e revisados antes da implementação.

**Unidade:**
- `get-order-status.use-case.spec.ts`: pedido inexistente → `OrderNotFoundError`; caminho feliz devolve o pedido.
- `isFinalStatus`: `it.each` com os quatro status.

**Repositório** (`order.repository.test.ts`): `findById` devolve `null` para id desconhecido e o pedido gravado para id conhecido.

**Fluxo HTTP** (`test/orders/order-status.test.ts`):
- `422` para `orderId` fora do formato UUID.
- `404 ORDER_NOT_FOUND` para UUID sem pedido.
- `/openapi.json` documenta a rota com `200`, `404` e `422`, e o enum dos quatro status.
- Caminho feliz: checkout seguido do `GET` no `Location` devolvido → `200` com o mesmo `orderId`, `status: 'PENDING'`, `totalCents`, `Cache-Control: no-store` e `Retry-After: 2`.

## Restrições
- **NÃO** mudar status neste passo nem criar rota de escrita.
- **NÃO** cachear a resposta (nem no servidor, nem em intermediários).
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. README: a rota na tabela de endpoints e uma seção curta com o exemplo, os quatro status e o `Retry-After`.
3. `curl` no `Location` devolvido pelo checkout responde `200` com `status: "PENDING"`.
