---
name: backend-feature
description: Implement or change an endpoint, use case, repository, worker, job or infrastructure piece (cache, db, queue, ERP) in the case-cell-shop service following its module-per-domain structure, layer boundaries, observability and testing standards. Use when adding or modifying behavior in src/ (modules, infra, shared).
---

# Implementar uma funcionalidade no case-cell-shop

Leia antes: `prompts/01-setup.md` (estrutura de pastas e "Fronteiras e Acoplamento") e o prompt do passo
em andamento em `prompts/`. Mantenha simples: o menor código que entrega a garantia, em passo pequeno e
com commit atômico.

## 0. Entender e delimitar

- Qual problema do case isto resolve (vitrine, overselling, faturamento)? Qual invariante pode quebrar?
- Defina o **contrato** primeiro: entrada, saída, erros possíveis e se é síncrono ou assíncrono.
- Se houver ambiguidade de requisito, pergunte antes de codar.
- Escreva os testes do passo **comentados** e peça revisão antes de implementar.

## 1. Domínio (`src/modules/<módulo>/`)

- [ ] Tipos e funções puras do domínio no próprio módulo, sem I/O nem `Date.now()` (relógio injetado).
- [ ] Todo schema importa o `z` de `zod`, inclusive os de contrato HTTP (nunca o de `@hono/zod-openapi`).
- [ ] Erro de negócio novo: subclasse de `AppError` com `code` estável e `status`.

## 2. Caso de uso (`<módulo>/use-cases/`)

- [ ] Classe com dependências no construtor; dependa de **portas** (`interface`, importada com
      `import type` do próprio módulo ou do `index.ts` do módulo dono) que recebem e devolvem tipos de
      domínio, e peça só o que usa.
- [ ] Sem Hono, sem Drizzle, sem `process.env`, sem `new` de infraestrutura (o `pnpm lint` barra imports).
- [ ] Recurso disputado? Update condicional ou compare-and-set no repositório, **nunca** check-then-act.
- [ ] Efeito colateral? Defina a chave de idempotência.
- [ ] I/O externo fora da transação e com timeout; retry fica na fila, não aqui.
- [ ] Log com `event` (métrica e span depois do prompt de observabilidade).

## 3. Repositório e infraestrutura (`<módulo>/repositories/`, `<módulo>/database/`, `src/infra/`)

- [ ] Repositório declara `implements` da porta (`class DrizzleXRepository implements XRepository`) e
      recebe o `db` pelo construtor; nunca devolve linhas do Drizzle (`InferSelectModel`).
- [ ] O contrato fica no módulo dono da implementação; outro módulo importa só o tipo pelo `index.ts`.
- [ ] Contrato e implementação em arquivos separados, como em `infra/`: `<recurso>.repository.ts` traz
      a `interface` e os tipos que ela recebe e devolve (sem Drizzle); `<tecnologia>-<recurso>.repository.ts`
      traz a classe (`drizzle-order.repository.ts`). Caso de uso importa só o contrato. Tipo de domínio
      usado por mais de uma camada (`OrderStatus`, `Currency`) fica na raiz do módulo, não no repositório.
      Nada de `*.types.ts` nem pasta `types/`: o tipo mora com quem o define.
- [ ] Operação atômica inteira dentro de um método do repositório; não exponha `tx` ao caso de uso.
- [ ] Tabela nova: schema em `<módulo>/database/`, reexportado em `src/infra/database/schema.ts`, e
      migration gerada com `pnpm db:generate`. Artefatos de banco que não são código (SQL gerado,
      `meta/` do Drizzle) ficam em `db/` na raiz (`db/migrations/`), fora do `src/`; o
      `drizzle.config.ts` fica na raiz por convenção. Seed em TypeScript é código e fica em `src/`.
- [ ] Todo I/O com timeout; erros classificados (transitório, timeout, permanente).
- [ ] Interface com mais de uma implementação? Mesma suíte de teste para todas.

## 4. Entrada (`<módulo>/http/`, worker ou job)

- [ ] Rota com `createRoute` + schemas zod declarando **todos** os responses (sucesso e erro), usando
      os envelopes e o `ProblemDetailsSchema` de `src/shared/http`.
- [ ] Um arquivo por responsabilidade em `http/` (referência: `src/modules/products/http/`):

      | Arquivo | Contém | Muda quando |
      |---|---|---|
      | `<recurso>.schema.ts` | schemas zod/OpenAPI do recurso (`ProductSchema`) e de entrada (body, params) | o recurso ganha ou perde campo |
      | `<módulo>.openapi.ts` | um `createRoute` por operação (`listProductsRoute`): método, caminho, entrada e respostas | muda status, erro ou header |
      | `<módulo>.routes.ts` | `register<Módulo>Routes(app, deps)`: só os handlers | muda o caso de uso chamado |

- [ ] Respostas do `createRoute` com os helpers de `src/shared/http/openapi/responses.ts`
      (`paginatedResponse`, `problemResponse(desc, { retryAfter })`), sem repetir `content` e
      `ProblemDetailsSchema` à mão. Formato que se repete em dois módulos vira helper novo ali.
- [ ] `*.schema.ts` em zod puro, documentado com `.meta({ id, description, example })` (o `id` vira o
      componente do OpenAPI), sem `.openapi()` nem import de Hono: só `*.openapi.ts` e `*.routes.ts`
      conhecem o framework. O `pnpm lint` barra Hono em `http/*.schema.ts` e `shared/http/schemas/`.
- [ ] Schemas e contratos são **importados**, nunca injetados: são declarativos e sem segunda
      implementação. Injeção (`deps`) é só para comportamento (casos de uso).
- [ ] Rota fina: valida, chama o caso de uso, mapeia o resultado. Erro sai pelo error handler global.
- [ ] Worker: valida a mensagem com zod, restaura `correlationId` e é idempotente.
- [ ] Worker ou job novo: um arquivo `src/workers/<nome>.worker.ts` com a função `<nome>Worker(deps)`,
      exportada no `src/workers/index.ts`, que devolve um `WorkerDefinition` (`{ name, trigger }`). O
      `trigger` é `interval` (timer, chama `run`), `queue` (consumer, chama `handle`) ou `loop` (laço que
      já se controla), e aponta para o caso de uso, recebido pronto. O arquivo só declara: sem `new`, sem
      logger, sem regra, sem Hono e sem Drizzle (o `pnpm lint` barra os imports).
- [ ] Não logue início, falha de ciclo nem parada no worker: o `BackgroundWorker` já loga `worker.started`,
      `worker.cycle_failed` (`error`), `worker.cycle_overrun` (`warn`), `worker.cycle_completed` (`debug`)
      e `worker.stopped`, com o campo `worker`. O que o ciclo decidiu é log do caso de uso.

## 5. Montagem (`src/composition/`, `app.ts`, `server.ts`, `config.ts`)

- [ ] Caso de uso e repositório novos: instancie em `createUseCases` (`composition/use-cases.ts`) e
      devolva no objeto; a dependência nova entra em `UseCasesDeps`, no `useCasesDepsFrom` (que traduz
      config e infra para produção, no mesmo arquivo) e no `createTestApp`. O `server.ts` não muda.
- [ ] Infraestrutura nova (fila, cliente externo): crie em `createInfra` (`composition/infra.ts`) e
      registre o `close` na lista de recursos, para o graceful shutdown fechar.
- [ ] Rota nova: só o `register<Módulo>Routes` no `app.ts`, que recebe `useCases` prontos (o lint
      barra `new` de repositório ou caso de uso ali).
- [ ] Worker novo: acrescente o `<nome>Worker(...)` na lista do `startWorker` (`composition/worker.ts`),
      que é o registro e o único lugar que monta: ele cria um `BackgroundWorker` por definição, com o
      logger, dá `start()` em todos e chama o `stop()` de cada um no shutdown. Dependência nova comum a
      todo worker entra só ali.
- [ ] Config nova só em `config.ts` + `.env.example`.

## 6. Testes

Unidade em `.spec.ts` ao lado do arquivo (`src/`); integração em `test/integration/<área>/*.test.ts`; helpers em
`test/helpers/`. Como escrever cada teste (`makeSut`, Arrange-Act-Assert, erros antes do caminho feliz):
skill `.claude/skills/testing/SKILL.md`.

- [ ] Caso de uso com implementações falsas das portas e relógio controlado (`<caso>.use-case.spec.ts`).
- [ ] Repositório com SQL real no PGlite (`createTestDatabase`), em `test/integration/<área>/`.
- [ ] Integração HTTP via `client` do `createTestApp` cobrindo sucesso e cada erro do contrato, em `test/integration/<área>/`.
- [ ] Concorrência real (`Promise.all`) quando houver recurso disputado, com asserção da invariante;
      rode também contra PostgreSQL real (`TEST_DATABASE_URL`), porque o PGlite serializa conexões.
- [ ] Caminho de falha: timeout, retry, DLQ ou fallback, conforme o caso.

## 7. Fechar o passo

- [ ] `pnpm typecheck && pnpm lint && pnpm test` passando.
- [ ] `docs/` atualizado se mudou fluxo, contrato, comando ou decisão; README só se mudou como rodar ou uma decisão principal.
- [ ] Linha do prompt atualizada no índice `PROMPTS.md` (status, commits e observações).
- [ ] Commit atômico seguindo a skill `commit` (`.claude/skills/commit/SKILL.md`). Pare e peça revisão.

## Helpers e arquivo limpo

Cada arquivo guarda só a sua responsabilidade (o repositório, o caso de uso, a rota). Função auxiliar vai
para o destino que diz quem pode reusá-la:

| Helper | Destino | Exemplo |
|---|---|---|
| Não depende do domínio nem de lib de infra | `src/shared/<assunto>/<nome>.ts`, com `.spec.ts` ao lado | `formatBrl` em `shared/format/currency.ts` |
| Não depende do domínio, mas depende de driver ou lib de infra | `src/infra/<assunto>/<nome>.ts`, com `.spec.ts` | `isUniqueViolation` em `infra/database/errors.ts` |
| Regra do domínio usada por 2+ arquivos do módulo | `src/modules/<módulo>/<assunto>.ts` | `isFinalStatus` em `orders/order-status.ts` |
| Regra do domínio usada por um arquivo só | fim do próprio arquivo, sem `export` | `hashRequest` no `PlaceOrderUseCase` |
| Repetido em 2+ arquivos de teste | `test/helpers/<assunto>.ts` | `seedProduct`, `makeErpDouble` |

- [ ] Antes de escrever, procure API nativa: `structuredClone` (cópia profunda), `Intl` (moeda, data),
      `node:crypto` (hash, UUID), `AbortSignal.timeout`. Lib nova só quando substituir vários helpers ou
      lógica difícil de acertar sozinho, e entra no passo que a usa.
- [ ] Nome pelo que faz (`formatBrl`, `compareStrings`), um assunto por arquivo; nada de `utils.ts`.
- [ ] Dentro do arquivo, sem repetição: projeção de `select` e mapeamento de linha repetidos viram uma
      constante e uma função `to<Tipo>` no próprio arquivo.

## Imports

- [ ] Fora do diretório atual, use alias, nunca `../`: `@/` para `src/` (`@/infra/database/client.js`)
      e `@test/` para `test/` (`@test/helpers/app.js`, inclusive num `.spec.ts`). Mesmo diretório: `./`.
- [ ] Mantenha a extensão `.js` (ESM com `NodeNext`). O `tsc` não reescreve o alias: o `tsc-alias` do
      `pnpm build` faz isso no `dist/`; o `tsx` e o vitest (`resolve.tsconfigPaths`) leem o `tsconfig`.

## Antipadrões (recuse)

- Camada, interface ou classe que só repassa chamada, criada "para o futuro".
- Caso de uso importando Hono, Drizzle ou recebendo `db`/`tx`.
- Checkout lendo preço ou estoque do cache para decidir.
- `try/catch` que engole erro ou loga e segue sem decidir.
- Retry em laço dentro da requisição HTTP.
- Marcar `FAILED` após timeout do ERP sem reconciliar.
- `orderId`/`productId` como label de métrica.
- `any`, `utils.ts` genérico, `process.env` fora de `config.ts`.
- Comentário que repete o nome ou o tipo (`/** Order id. */` em `orderId`), narra o código linha a
  linha ou cita o processo (passo, prompt, "entra depois"). Comente o porquê, a regra que não pode ser
  quebrada e o contrato que o tipo não expressa; o resto sai.
