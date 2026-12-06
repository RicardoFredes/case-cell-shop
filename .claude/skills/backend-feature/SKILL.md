---
name: backend-feature
description: Implement or change an endpoint, service, worker, job or infrastructure piece (cache, db, queue, ERP) in the case-cell-shop service following its simple module-per-domain structure, SOLID, observability and testing standards. Use when adding or modifying behavior in src/ (catalog, checkout, orders, billing, db, erp).
---

# Implementar uma funcionalidade no case-cell-shop

Leia antes: `docs/architecture.md` (módulos, fluxos, invariantes) e `docs/coding-standards.md` (regras).
Mantenha simples: o menor código que entrega a garantia, em passo pequeno e com commit atômico.

## 0. Entender e delimitar

- Qual problema do case isto resolve (vitrine, overselling, faturamento)? Qual invariante pode quebrar?
- Defina o **contrato** primeiro: entrada, saída, erros possíveis e se é síncrono ou assíncrono.
- Se houver ambiguidade de requisito, pergunte antes de codar.

## 1. Regra e tipos (no módulo)

- [ ] Tipos e funções puras no próprio módulo (ex.: `orders/order.ts`), sem I/O nem `Date.now()`.
- [ ] Erro de negócio novo: classe com `code` estável e `httpStatus`.
- [ ] Mudou status de pedido? Atualize a máquina de estados e o diagrama em `docs/architecture.md`.

## 2. Serviço (`<modulo>/<modulo>.service.ts`)

- [ ] Dependências via `constructor(private readonly deps: {...})`; use `Pick<>` para receber só o necessário.
- [ ] Sem import de Hono, sem `process.env`, sem `new` de infraestrutura.
- [ ] Recurso disputado? Update condicional ou compare-and-set, **nunca** check-then-act.
- [ ] Efeito colateral? Defina a chave de idempotência.
- [ ] I/O externo fora da transação; retry fica na fila, não aqui.
- [ ] Span `modulo.operacao`, log com `event` e métricas da operação.

## 3. Infraestrutura (`db/`, `erp/`, `catalog/cache.ts`, `billing/queue.ts`)

- [ ] Só crie interface se houver segunda implementação real ou troca necessária em teste.
- [ ] Todo I/O com timeout; erros classificados (transitório, timeout, permanente).
- [ ] Persistência em memória documenta o SQL equivalente no comentário.
- [ ] Interface com mais de uma implementação? Mesma suíte de teste para todas.

## 4. Entrada (`<modulo>.routes.ts`, worker ou job)

- [ ] Rota com `createRoute` + schema zod declarando **todos** os responses (sucesso e erro).
- [ ] Rota fina: valida, chama o serviço, mapeia o resultado. Erro sai pelo handler de Problem Details em `http/`.
- [ ] Worker: valida a mensagem com zod, restaura `traceparent` e `correlationId`, e é idempotente.

## 5. Montagem (`app.ts`, `config.ts`)

- [ ] Instancie e injete no `app.ts`. Config nova só em `config.ts` + `.env.example`.

## 6. Testes (`test/`)

- [ ] Unitário do serviço com as implementações em memória e `Clock` controlado.
- [ ] Integração HTTP via `app.request()` cobrindo sucesso e cada erro do contrato.
- [ ] Concorrência real (`Promise.all`) quando houver recurso disputado, com asserção da invariante.
- [ ] Caminho de falha: timeout, retry, DLQ ou fallback, conforme o caso.

## 7. Fechar o passo

- [ ] `pnpm typecheck && pnpm lint && pnpm test` passando.
- [ ] Docs atualizados se mudou fluxo, contrato, métrica ou decisão (`docs/`, README, OpenAPI).
- [ ] Linha do prompt atualizada no índice `PROMPTS.md` (commits gerados e intervenções).
- [ ] Commit atômico seguindo a skill `commit` (`.claude/skills/commit/SKILL.md`). Pare e peça revisão.

## Antipadrões (recuse)

- Camada, interface ou classe que só repassa chamada, criada "para o futuro".
- Serviço lendo preço ou estoque do cache para decidir o checkout.
- `try/catch` que engole erro ou loga e segue sem decidir.
- Retry em laço dentro da requisição HTTP.
- Marcar `FAILED` após timeout do ERP sem reconciliar.
- `orderId`/`productId` como label de métrica.
- `any`, `utils.ts` genérico, `process.env` fora de `config.ts`.
