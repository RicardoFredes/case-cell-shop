# 21 - Operação: agir sobre a DLQ e os pedidos sem desfecho

## Objetivo
Hoje, dois casos terminam em log sem ferramenta para agir:
- **Mensagem na DLQ** (passo 18): fica em `dead_letter_messages` e só sai com SQL à mão. Depois de uma
  queda do banco, dezenas de pedidos ficam `PENDING` sem caminho de volta para a queue.
- **Pedido que esgotou a reconciliação sem resposta do ERP** (passo 19): fica `RECONCILING`, fora do job,
  com o log `order.reconciliation_exhausted`. Só um `UPDATE` à mão resolve, e um `UPDATE` errado fatura duas
  vezes ou devolve o estoque de um pedido faturado.

Este passo cria **rotas de operação em `/devtools/ops`**: listar e reprocessar ou descartar mensagens da
DLQ, e listar os pedidos sem desfecho, devolvê-los à reconciliação ou resolvê-los à mão. **Toda ação reusa
as transições condicionais que já existem** (`resolveInvoiced`, `resolveFailed`), para que a operação nunca
quebre as regras que o worker e a reconciliação respeitam.

**Simplificação:** as rotas ficam em `/devtools`, então não existem em produção. Em produção,
os mesmos use cases ficariam atrás de autenticação, com usuário e auditoria; o README documenta.

**Pré-requisitos:**
- passo 18: `dead_letter_messages`, `DrizzleDeadLetterStore` e o contrato `Queue` (`src/infra/queue/`);
- passo 19: `reconciliation_attempts`, `RECONCILIATION_MAX_ATTEMPTS`, `resolveInvoiced`, `resolveFailed` e
  `ReconcileOrdersUseCase`;
- passo 20: `meter` e `tracer` opcionais nos use cases (no-op em `src/shared/observability/noop.ts`) e os
  gauges de `src/composition/gauges.ts` (DLQ e pedidos `RECONCILING`).

## Escopo
- DLQ: listar, reprocessar (uma ou em lote) e descartar, com o desfecho gravado na própria linha.
- Pedidos sem desfecho: listar, devolver à reconciliação e resolver à mão (`INVOICED` com a nota
  encontrada no ERP, ou `FAILED`).
- Log de cada ação e alertas sugeridos sobre os logs e as métricas existentes.
- Fica de fora:
  - autenticação, usuários e tabela de auditoria: as rotas são de devtools (evolução no README);
  - envio de alertas (webhook, e-mail): os alertas se configuram sobre logs e métricas na plataforma de
    observabilidade (evolução no README);
  - interface gráfica: só a API, com o `/docs`;
  - RabbitMQ (passo 22): o reprocesso publica pelo contrato `Queue`, que não muda.

## O que cada ação garante

| Ação | Transição | Por que é segura |
|---|---|---|
| Reprocessar mensagem da DLQ | Republica a mensagem original na queue | O consumer já é idempotente: pedido fora de `PENDING` ou com claim não chama o ERP |
| Descartar mensagem da DLQ | Só marca a linha | Nada muda no pedido |
| Devolver pedido à reconciliação | Zera `reconciliation_attempts` e `next_reconciliation_at` | O job consulta a nota no ERP antes de faturar, como sempre |
| Resolver como `INVOICED` | `resolveInvoiced` com o `invoiceId` informado | Só muda pedido incerto; quem opera confirmou a nota no ERP |
| Resolver como `FAILED` | `resolveFailed`, devolve o estoque | Só muda pedido incerto; exige justificativa, porque a nota pode existir |

## Requisitos

### 1. DLQ (`src/modules/operations/`)
Módulo novo, dono da administração da DLQ (que é infraestrutura e não pertence a nenhum módulo de
negócio), com `http/`, `use-cases/` e `repositories/`.

- Colunas novas em `dead_letter_messages` (migration nova, depois da 0008): `resolved_at` e `resolution` (`reprocessed` ou
  `discarded`). Linha sem `resolved_at` está pendente. Nenhuma linha é apagada.
- `GET /devtools/ops/dead-letters?status=pending|resolved&type=&reason=&page=&limit=`: lista, mais antiga
  primeiro, com `{ items, page, limit, totalItems }`. `payload` vem inteiro.
- `POST /devtools/ops/dead-letters/{id}/reprocess`: na mesma transação, trava a linha (`FOR UPDATE`),
  confere que está pendente, publica a mensagem original com timeout (`OPS_PUBLISH_TIMEOUT_MS`, padrão
  2000) e marca `reprocessed`. Falha ao publicar faz rollback: a linha continua pendente (`503`
  `QUEUE_UNAVAILABLE`). Linha já resolvida: `409` `DEAD_LETTER_ALREADY_RESOLVED`. Inexistente: `404`
  `DEAD_LETTER_NOT_FOUND`.
- `POST /devtools/ops/dead-letters/reprocess` com `{ type?, reason?, limit }` (`limit` de 1 a 100):
  busca os ids pendentes do filtro, mais antigos primeiro, e reprocessa cada um como o reprocesso individual,
  numa transação própria; responde `{ reprocessed, failed }`. Uma falha ao publicar não interrompe o lote:
  aquela linha fica pendente. Dois lotes simultâneos disputam a mesma linha pelo `FOR UPDATE`: o segundo
  espera, vê a linha resolvida e a pula, sem contar como falha.
- `POST /devtools/ops/dead-letters/{id}/discard` com `{ note }` (obrigatória): marca `discarded`. Para
  mensagens que reprocessar não conserta (payload inválido).
- Reprocessar não muda o `id` da mensagem: o consumer deduplica por ele. Se a mensagem voltar a falhar, cai
  na DLQ de novo como uma linha nova; a antiga continua `reprocessed`.
- O gauge da DLQ em `src/composition/gauges.ts` passa a contar só as pendentes (`resolved_at` nulo).
- A DLQ não guarda o `traceContext` da mensagem: o reprocesso abre um trace novo, ligado ao original pelo
  `correlationId`, que a DLQ guarda. Guardar o `traceContext` fica como evolução.

### 2. Pedidos sem desfecho (`src/modules/orders/`)
- `OrderRepository` ganha:
  - `findStuck({ maxAttempts, page, limit })`: pedidos `RECONCILING` com
    `reconciliation_attempts >= maxAttempts`, mais antigos primeiro, com `status_reason`, tentativas,
    `invoicing_started_at` e `created_at`;
  - `restartReconciliation(orderId)`: só para pedido incerto; zera tentativas e `next_reconciliation_at`.
- Rotas (arquivos `orders-ops.*` em `src/modules/orders/http/`):
  - `GET /devtools/ops/orders/stuck?page=&limit=`;
  - `POST /devtools/ops/orders/{orderId}/reconciliation/restart`: devolve ao job. `409`
    `ORDER_NOT_UNCERTAIN` se o pedido não for incerto; `404` `ORDER_NOT_FOUND`;
  - `POST /devtools/ops/orders/{orderId}/resolve` com `{ "status": "INVOICED", "invoiceId": "...", "note"? }`
    ou `{ "status": "FAILED", "note": "..." }` (`note` obrigatória no `FAILED`). `status_reason` vira
    `manual`. Mesmos `404` e `409`.
- Um pedido `RECONCILING` ainda no job (tentativas abaixo do limite) também pode ser resolvido à mão: as
  transições condicionais garantem que só um dos dois muda o pedido.
- Os use cases de ação recebem `tracer` opcional (um span por ação), como os outros de `orders`. Sem
  métrica nova: ação de operação é rara, e o log `ops.action` já a conta.

### 3. Log de cada ação e alertas
- Toda ação loga `ops.action` (`warn`) com `action`, `targetType` (`dead_letter` ou `order`), `targetId` e
  `note`, depois que a mudança aconteceu. Ação recusada (`404`, `409`) não loga `ops.action`.
- README, "Alertas sugeridos", sem código. Os alertas se configuram na plataforma de observabilidade
  (ex.: Log Monitor do Datadog sobre o JSON do stdout), não na API. Tabela com o alerta, a query pronta
  (`@event:<nome>` para log, nome da métrica para gauge), a condição e o que fazer, usando a rota deste
  passo quando houver:
  - `@event:queue.dead_lettered` acima de N em 5 min: queda em massa, reprocessar em lote;
  - qualquer `@event:order.reconciliation_exhausted`: pedido sem desfecho, resolver à mão;
  - qualquer `@event:queue.dead_letter_failed` (`fatal`): mensagem só no log, nem a DLQ gravou;
  - DLQ pendente crescendo (gauge do passo 20).

  O envio (Slack, PagerDuty, webhook) é configurado no monitor; webhook na API fica como evolução.
- **Nome de evento é contrato.** O `event` dos logs alertáveis é a chave dos monitores: renomear quebra o
  alerta em silêncio. O README lista esses eventos como contrato, e o `AGENTS.md` ganha a regra: evento de
  log não se renomeia sem atualizar o README e avisar no commit (`BREAKING CHANGE` no rodapé). Os nomes
  ficam numa constante exportada (`ALERTABLE_LOG_EVENTS` em `src/shared/observability/log-events.ts`),
  usada por quem loga, e um unit test fixa a lista com os nomes literais: renomear quebra o teste, e quem
  renomeia é lembrado de atualizar os monitores.

### 4. Montagem e config
| Variável | Padrão | O que faz |
|---|---|---|
| `OPS_PUBLISH_TIMEOUT_MS` | `2000` | Prazo para republicar uma mensagem da DLQ |

- `app.ts`: as rotas entram no bloco `if (devtools)`, com a tag `devtools`.
- README: seção "Operação", com o roteiro (DLQ depois de uma queda do banco; pedido esgotado), o que cada
  ação garante, os alertas sugeridos e a evolução para produção (autenticação, auditoria, envio de alertas).
- `http/ops.http` com as requisições do roteiro.

## Testes
Seguindo a skill `testing`.

**Use cases de DLQ, unit test** (`src/modules/operations/use-cases/*.spec.ts`):
- Business rules: reprocessar linha já resolvida falha, sem publicar.
- Dependency failures: falha ao publicar devolve erro e a linha não é marcada; no lote, uma falha não
  interrompe as outras.

**Eventos alertáveis, unit test** (`src/shared/observability/log-events.spec.ts`): a lista é exatamente
`queue.dead_lettered`, `queue.dead_letter_failed` e `order.reconciliation_exhausted`.

**Rotas, integration test** (`test/ops/*.test.ts`):
- Invalid input: `limit` fora de 1 a 100, `FAILED` sem `note`, `INVOICED` sem `invoiceId`, `discard` sem
  `note`: `422`.
- Business rules:
  - sem `devtools`, as rotas não existem (`404`);
  - reprocessar duas vezes: `409` na segunda;
  - resolver pedido já final: `409`, nada muda.
- Happy path:
  - mensagem de pedido `PENDING` na DLQ, reprocessada: o consumer fatura e o pedido vai a `INVOICED`;
  - pedido esgotado devolvido à reconciliação: o próximo ciclo o pega;
  - pedido resolvido como `FAILED`: estoque devolvido, `status_reason` `manual`, log `ops.action` com a nota.

## Restrições
- **NÃO** mudar status de pedido com `UPDATE` próprio: só pelas transições condicionais do repository.
- **NÃO** chamar o ERP nas rotas de operação: quem consulta e fatura é a reconciliação.
- **NÃO** apagar linhas da DLQ: resolvida fica marcada, para a análise.
- **NÃO** registrar as rotas fora do bloco `if (devtools)`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. Uma mensagem na DLQ de um pedido `PENDING` (inserida com `make psql` ou por falha forçada), reprocessada
   por `POST /devtools/ops/dead-letters/{id}/reprocess`, leva o pedido a `INVOICED`; a linha fica
   `reprocessed`.
3. Com `RECONCILIATION_MAX_ATTEMPTS=1` e o cenário `lookup-down`, o pedido aparece em
   `GET /devtools/ops/orders/stuck`; `restart` com o ERP saudável leva a `INVOICED` no próximo ciclo.
4. `resolve` com `FAILED` devolve o estoque, grava `status_reason` `manual` e loga `ops.action` com a nota.
