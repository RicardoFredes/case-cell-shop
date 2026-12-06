# 01 - Setup Inicial e Arquitetura Base

## Objetivo
Estruturar a base de uma aplicação backend em Node.js com TypeScript utilizando arquitetura modular orientada a domínio, sem implementar ainda as regras de negócio ou contratos específicos dos módulos (`orders`, `products`, `checkout`).

## Stack e Ferramentas Obrigatórias
- **Runtime & Gerenciador:** Node.js (última versão LTS, fixada em `.nvmrc`, `engines` e na imagem Docker) + `pnpm` (fixado via `packageManager`) + TypeScript (`strict: true`).
- **Framework HTTP:** Hono (`@hono/node-server`) — consulte a referência em `https://hono.dev/llms.txt`.
- **Documentação API:** `@hono/zod-openapi` + Scalar/Swagger UI configurado no `/docs` (e spec em `/openapi.json`).
- **Banco de Dados & ORM:**
  - **Produção/Dev:** PostgreSQL com driver `pg` (`node-postgres`) + `drizzle-orm` + `drizzle-kit` (migrations).
  - **Testes:** PGlite (`@electric-sql/pglite`) em memória, para rodar os testes de integração rapidamente sem container e com o mesmo schema `pg` do Drizzle e o mesmo SQL de produção. Como o PGlite atende uma conexão por vez, testes de concorrência também rodam contra PostgreSQL real quando `TEST_DATABASE_URL` estiver definida.
  - **Sem `DATABASE_URL`:** a aplicação usa PGlite em memória como fallback, para que `pnpm dev` rode sem Docker.
- **Testes:** `vitest` com dois projetos: unidade em `src/**/*.spec.ts`, ao lado do código, e integração em `test/**/*.test.ts` via `app.request()` (convenção definida em `prompts/05-convencao-testes.md`).
- **Logs:** logger estruturado (`pino`) integrado ao `AsyncLocalStorage` para propagar `requestId` (`x-request-id`) e `correlationId` (`x-correlation-id`). Tracing com OpenTelemetry fica para o prompt de observabilidade.
- **Infraestrutura Local:** `Dockerfile` multi-stage baseado na imagem oficial do Node LTS em Alpine (usuário non-root) + `docker-compose.yml` com PostgreSQL e Jaeger opcional (profile `observability`), sem que a API falhe ou polua os logs quando ele estiver desligado. `.env.example` lista apenas as variáveis usadas. `Makefile` com atalhos para instalar as dependências, rodar localmente (`make dev`) e subir, derrubar e inspecionar os containers. O `.env` é carregado automaticamente por `pnpm dev` e `pnpm start`.

## Convenções de Arquitetura e Código
- **Paradigma:** Utilizar **classes** para casos de uso (`UseCases`), repositórios (`Repositories`), erros customizados (`AppError`), aplicando injeção de dependência via construtor.
- **Isolamento de Módulos:** Cada domínio em `src/modules/` deve expor apenas o necessário através de seu arquivo `index.ts`. Nenhum módulo pode importar arquivos internos de outro módulo.
- **Boundary HTTP:** O `Context` do Hono (`c`) deve ficar restrito à camada `http/`. Use cases não devem conhecer detalhes de HTTP.
- **Fronteiras e Acoplamento:**
  Hono e Drizzle são detalhes de borda: ficam presos às camadas que precisam deles e nunca chegam aos casos de uso. A injeção de dependência existe para **testabilidade e fronteiras claras**, não para trocar de framework ou ORM; não crie abstrações para cenários hipotéticos.

  - **Quem importa o quê:**

    | Camada | Pode importar | Não pode importar |
    |---|---|---|
    | `modules/*/use-cases` | `zod`, `shared/errors`, tipos de domínio e, só com `import type`, as interfaces de portas (do próprio módulo ou do `index.ts` do módulo dono) e os contratos de serviços externos (ex.: `ErpService` de `infra/erp`) | `hono`, `@hono/*`, `drizzle-orm`, `pg`, `@electric-sql/pglite`, implementações de repositório (`drizzle-*.repository`) |
    | `modules/*/repositories`, `modules/*/database` | `drizzle-orm`, `infra/database` | `hono`, `@hono/*` |
    | `modules/*/http` | `hono`, `@hono/zod-openapi`, `shared/http`, os casos de uso do módulo | `drizzle-orm`, `pg`, `@electric-sql/pglite`, implementações de repositório (`drizzle-*.repository`) |
    | `infra/database` | Drizzle e drivers | `hono`, `@hono/*` |
    | `composition/` (composition root) | tudo, menos Hono: é o único lugar que instancia e conecta as peças | `hono`, `@hono/*` |
    | `app.ts` | Hono, `shared/http`, os `register*Routes` dos módulos e o tipo `UseCases` | implementações de repositório e casos de uso para instanciar (recebe `useCases` prontos) |
    | `server.ts` | `composition/`, `app.ts`, `config.ts`: só boot e graceful shutdown | — |

    *(Ajustado depois: antes `app.ts` e `server.ts` eram o composition root e instanciavam tudo. O worker precisa dos mesmos casos de uso sem o HTTP, então a montagem foi para `src/composition/`, e o `pnpm lint` fiscaliza as três linhas acima.)*

  - **Portas como interfaces, com `implements`:** contratos de comportamento (portas de repositório e serviços externos, como `ErpService`) são declarados com `interface` (ex.: `interface OrderRepository { findStatus(orderId: string): Promise<OrderStatus | null> }`), recebem e devolvem **tipos de domínio**, nunca linhas do Drizzle (`InferSelectModel`), e toda classe que os implementa declara `implements` (ex.: `class DrizzleOrderRepository implements OrderRepository`), recebendo o `db` pelo construtor. Formatos de dados (`ErpProduct`, `Product`) continuam `type`. *(Ajustado depois: antes as portas eram `type` satisfeitos só pela forma; o `implements` explícito deixa o contrato verificável na própria classe.)* Contrato e implementação ficam em arquivos separados: `repositories/order.repository.ts` (interface e tipos) e `repositories/drizzle-order.repository.ts` (classe), no mesmo formato de `infra/cache/cache.ts` e `memory-cache.ts`. *(Ajustado depois: antes os dois dividiam o mesmo arquivo.)*
  - **Onde fica o contrato:** no módulo dono da implementação. Se a implementação está em outro módulo (ex.: `StockReader` em `inventory`, usado por `products`), o consumidor importa só o tipo pelo `index.ts` do dono, e a dependência vai sempre do consumidor para o dono. Se está no mesmo módulo, a interface fica ao lado do repositório e o caso de uso importa só o tipo (`import type`).
  - **Sem interface "para o futuro":** casos de uso e classes sem segunda implementação (dublês de teste contam) não ganham interface.
  - **Transações:** a operação atômica fica **dentro de um único método de repositório** (ex.: o checkout reserva estoque, cria o pedido e grava o outbox em `placeOrder`), sem expor `tx` ao caso de uso. Só crie uma porta genérica de transação (`runInTransaction`) se surgir um segundo caso real de transação entre repositórios.
  - **Composition root em `src/composition/`:** montagem explícita em funções, sem container de DI (*Pure DI*):
    - `infra.ts`: `createInfra(config, logger)` cria banco, cache e ERP, e devolve um `close()` que fecha os recursos na ordem inversa da criação. Recurso novo (fila, cliente HTTP) entra na lista de `close`.
    - `use-cases.ts`: `createUseCases(deps)` instancia repositórios e casos de uso **uma vez por processo** e devolve todos num objeto. Cada ponto de entrada (HTTP, worker) pega o que precisa desse mesmo grafo, e instâncias que precisam ser únicas (cache em memória, pool do banco) não se duplicam.
    - Não crie uma factory por caso de uso: ela esconde o compartilhamento de instâncias e multiplica arquivos sem ganho em teste. Quando `createUseCases` passar de uma tela (uns 4 ou 5 módulos), divida **por módulo** (`composition/orders.ts` com `createOrdersUseCases`), mantendo `createUseCases` como a junção.
  - **Infraestrutura mínima para quem consome:** dependências pedem só o que usam (ex.: a readiness recebe `{ ping(): Promise<void> }`, não o banco inteiro).
  - **Schemas zod:** todo schema importa o `z` de `zod`, inclusive os de contrato HTTP (`http/*.schema.ts` e `shared/http/schemas/`), documentados para o OpenAPI com `.meta({ id, description, example })`. Só o `createRoute` e o `OpenAPIHono` vêm de `@hono/zod-openapi`, em `*.openapi.ts`, `*.routes.ts` e no composition root. *(Ajustado depois: antes os schemas de contrato usavam o `z` de `@hono/zod-openapi` e o `.openapi()`, o que os prendia ao Hono.)*
  - **Testes:** casos de uso são testados com implementações falsas das portas (objetos simples que satisfazem o tipo); repositórios são testados com SQL real no PGlite.
  - **Fiscalização automática:** configure a regra `noRestrictedImports` do biome por pasta para que `pnpm lint` falhe quando uma camada importar o que não pode. A regra não depende de revisão humana.

## Estrutura de Pastas a Criar
```text
├── db/
│   └── migrations/                      # SQL gerado pelo drizzle-kit (artefato, não código)
├── Dockerfile
├── Makefile
├── docker-compose.yml
├── drizzle.config.ts
├── vitest.config.ts
├── tsconfig.json
├── package.json
└── src/
    ├── infra/
    │   ├── database/
    │   │   ├── client.ts                # Conexão Pool (pg) + Drizzle (PGlite em teste ou sem DATABASE_URL)
    │   │   └── schema.ts                # Reexporta schemas dos módulos para o drizzle-kit
    │   └── telemetry/
    │       └── logger.ts                # Logger Pino com mixin de requestId e correlationId
    │
    ├── shared/
    │   ├── errors/                      # AppError, NotFoundError, ValidationError, UnauthorizedError
    │   └── http/
    │       ├── context/                 # AsyncLocalStorage para requestId e correlationId
    │       └── middlewares/             # request-context, logger, global error-handler
    │
    ├── modules/                         # Criar apenas a estrutura de pastas com placeholders (.gitkeep ou exports vazios)
    │   ├── orders/
    │   │   ├── database/
    │   │   ├── repositories/
    │   │   ├── use-cases/
    │   │   ├── http/
    │   │   └── index.ts
    │   ├── products/
    │   │   ├── database/
    │   │   ├── repositories/
    │   │   ├── use-cases/
    │   │   ├── http/
    │   │   └── index.ts
    │   └── checkout/
    │       ├── database/
    │       ├── repositories/
    │       ├── use-cases/
    │       ├── http/
    │       └── index.ts
    │
    ├── composition/                     # Composition root (ajustado depois): infra.ts e use-cases.ts
    ├── app.ts                           # Instância OpenAPIHono, middlewares globais, rota /health e /docs
    └── server.ts                        # Entrypoint que inicia o @hono/node-server com graceful shutdown
```

## Restrições (O que NÃO fazer nesta etapa)
- **NÃO** crie tabelas, schemas, DTOs, repositórios ou casos de uso reais para `orders`, `products` ou `checkout` ainda. Deixe apenas a estrutura de diretórios pronta.
- **NÃO** utilize `any` no TypeScript.

## Critérios de Conclusão
1. `pnpm install` e `pnpm build` executam sem erros de tipagem.
2. `pnpm test` executa um teste de fumaça (smoke test) validando `GET /health` retornando status `200` com headers `x-request-id` e `x-correlation-id`.
3. `GET /docs` e `GET /openapi.json` respondem corretamente com a especificação OpenAPI inicial.
4. `pnpm dev` sobe sem `DATABASE_URL` (PGlite) e `docker compose up` sobe API + PostgreSQL.
5. `AGENTS.md` reflete a stack e a estrutura deste prompt.
6. `README.md` explica como rodar com Docker (sem precisar de Node na máquina) e localmente.
